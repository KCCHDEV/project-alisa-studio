import { afterEach, expect, test } from 'bun:test';
import { LLMClient, isFinalError, isModelUnavailable, resetModelFallbacks, type RetryInfo } from '../src/llm/client.ts';
import { ContextManager } from '../src/core/context.ts';
import { groupModels, modelGroup } from '../src/web/model-groups.ts';
import { manageSkillTool } from '../src/tools/skill-ops.ts';

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

const reply = (text: string) => new Response(
  `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
  { headers: { 'Content-Type': 'text/event-stream' } },
);

/** A gateway where each model answers with whatever `behave` says; records the order of models asked. */
function gateway(behave: (model: string, call: number) => Response) {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json() as { model: string };
      asked.push(body.model);
      return behave(body.model, asked.length);
    },
  });
  servers.push(server);
  return { baseURL: `http://127.0.0.1:${server.port}/v1`, asked };
}

test('a model out of quota hands over to the next one after two tries, and the switch is reported', async () => {
  const { baseURL, asked } = gateway(model => model === 'auto/best-coding'
    ? Response.json({ error: { message: 'Quota exceeded' } }, { status: 429 })
    : reply(`answer from ${model}`));
  const retries: RetryInfo[] = [];
  const client = new LLMClient({ baseURL, apiKey: '', model: 'auto/best-coding', fallbackModels: ['openai/gpt-5-mini', 'auto/best-coding', ''], maxRetries: 6, retryDelayMs: 1 });
  expect(client.models()).toEqual(['auto/best-coding', 'openai/gpt-5-mini']);

  const result = await client.chatStream([], [], { onRetry: info => retries.push(info) });
  expect(result.content).toBe('answer from openai/gpt-5-mini');
  expect(result.model).toBe('openai/gpt-5-mini');
  expect(asked).toEqual(['auto/best-coding', 'auto/best-coding', 'openai/gpt-5-mini']);
  expect(retries.map(info => info.switchedTo)).toEqual([undefined, 'openai/gpt-5-mini']);
  expect(retries[1].model).toBe('auto/best-coding');
  expect(retries[1].delayMs).toBe(0);

  // The next request stays on the fallback instead of hitting the exhausted model again,
  // also from a new client (each chat message builds one).
  await client.chatStream([], [], {});
  expect(asked.at(-1)).toBe('openai/gpt-5-mini');
  expect(client.activeModel()).toBe('openai/gpt-5-mini');
  const nextMessage = new LLMClient({ baseURL, apiKey: '', model: 'auto/best-coding', fallbackModels: ['openai/gpt-5-mini'], maxRetries: 6, retryDelayMs: 1 });
  expect(nextMessage.activeModel()).toBe('openai/gpt-5-mini');
  await nextMessage.chatStream([], [], {});
  expect(asked.at(-1)).toBe('openai/gpt-5-mini');
  // Another gateway or model list is not affected.
  expect(new LLMClient({ baseURL, apiKey: '', model: 'auto/best-coding', fallbackModels: ['x'] }).activeModel()).toBe('auto/best-coding');
  resetModelFallbacks();
  expect(nextMessage.activeModel()).toBe('auto/best-coding');
  await client.chatStream([], [], {});
  // Choosing another model starts over from it.
  client.updateConfig({ model: 'auto/best-coding' });
  expect(client.activeModel()).toBe('auto/best-coding');
});

test('a model that is not served moves on at once', async () => {
  const { baseURL, asked } = gateway(model => model === 'gone/model'
    ? Response.json({ error: { message: 'Model not found' } }, { status: 404 })
    : reply('ok'));
  const retries: RetryInfo[] = [];
  const client = new LLMClient({ baseURL, apiKey: '', model: 'gone/model', fallbackModels: ['auto/fast'], maxRetries: 4, retryDelayMs: 1 });
  const result = await client.chatStream([], [], { onRetry: info => retries.push(info) });
  expect(result.content).toBe('ok');
  expect(asked).toEqual(['gone/model', 'auto/fast']);
  expect(retries).toHaveLength(1);
  expect(retries[0].switchedTo).toBe('auto/fast');
});

test('a bad key fails at once on every model, and a 4xx without fallbacks is not retried', async () => {
  const unauthorized = gateway(() => Response.json({ error: { message: 'Unauthorized: Invalid API key' } }, { status: 401 }));
  const client = new LLMClient({ baseURL: unauthorized.baseURL, apiKey: 'bad', model: 'a', fallbackModels: ['b'], maxRetries: 5, retryDelayMs: 1 });
  await expect(client.chatStream([], [], {})).rejects.toThrow('401');
  expect(unauthorized.asked).toEqual(['a']);

  const ambiguous = gateway(() => new Response('ambiguous model prefix gemini-2.5-flash', { status: 400 }));
  const single = new LLMClient({ baseURL: ambiguous.baseURL, apiKey: '', model: 'gemini-2.5-flash', maxRetries: 5, retryDelayMs: 1 });
  await expect(single.chatStream([], [], {})).rejects.toThrow('400');
  expect(ambiguous.asked).toHaveLength(1);
});

test('without fallbacks, overload keeps retrying the same model', async () => {
  const { baseURL, asked } = gateway((_model, call) => call < 3 ? new Response('Site Overloaded', { status: 529 }) : reply('cleared'));
  const client = new LLMClient({ baseURL, apiKey: '', model: 'only', maxRetries: 5, retryDelayMs: 1 });
  expect((await client.chatStream([], [], {})).content).toBe('cleared');
  expect(asked).toEqual(['only', 'only', 'only']);
});

test('error classes', () => {
  const error = (status: number, message: string) => Object.assign(new Error(`LLM API Error (${status}): ${message}`), { status });
  expect(isFinalError(error(401, 'Unauthorized'))).toBe(true);
  expect(isFinalError(error(400, 'Bad request'))).toBe(true);
  expect(isFinalError(error(400, 'quota exceeded, try again'))).toBe(false);
  expect(isFinalError(error(429, 'Too many requests'))).toBe(false);
  expect(isFinalError(error(503, 'unavailable'))).toBe(false);
  expect(isFinalError(new Error('Unable to connect. Is the computer able to access the url?'))).toBe(false);
  expect(isFinalError(new Error('Task aborted'))).toBe(true);
  expect(isModelUnavailable(error(404, 'Model not found'))).toBe(true);
  expect(isModelUnavailable(error(400, 'model xyz is not supported'))).toBe(true);
  expect(isModelUnavailable(error(400, 'messages: field required'))).toBe(false);
});

test('models are grouped by what they are good for and searched by every word', () => {
  expect(modelGroup('auto/best-coding')).toBe('coding');
  expect(modelGroup('qwen/qwen3-coder')).toBe('coding');
  expect(modelGroup('openai/o3')).toBe('reasoning');
  expect(modelGroup('deepseek/deepseek-r1')).toBe('reasoning');
  expect(modelGroup('google/gemini-2.5-flash')).toBe('fast');
  expect(modelGroup('meta-llama/llama-3.3-70b-instruct:free')).toBe('free');
  expect(modelGroup('auto/free')).toBe('free');
  expect(modelGroup('mistral/mistral-large')).toBe('other');

  const groups = groupModels(['openai/o3', 'auto/best-coding', 'a/zeta-coder', 'auto/fast', 'x/y:free', 'auto/best-coding']);
  expect(groups.map(group => group.id)).toEqual(['coding', 'reasoning', 'fast', 'free']);
  expect(groups[0].models).toEqual(['auto/best-coding', 'a/zeta-coder']);
  expect(groupModels(['openai/gpt-5-mini', 'google/gemini-2.5-flash', 'openai/o3'], 'openai mini').flatMap(group => group.models)).toEqual(['openai/gpt-5-mini']);
});

test("always-on plugin rules sit in Alisa's system prompt, with the Skill tool mapped to manage_skill", () => {
  const [system] = new ContextManager().prepareMessages([], undefined, [], [{ name: 'superpowers:using-superpowers', content: 'Use the Skill tool before any response.' }, { name: 'empty', content: '   ' }]);
  expect(system.content).toContain('## Always-on plugins (installed with Alisa)');
  expect(system.content).toContain('### superpowers:using-superpowers\nUse the Skill tool before any response.');
  expect(system.content).toContain('`manage_skill` with action `load`');
  expect(system.content).not.toContain('### empty');
  const [plain] = new ContextManager().prepareMessages([]);
  expect(plain.content).not.toContain('Always-on');
});

test('a bare skill name finds the one plugin skill of that name', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alisa-skill-'));
  try {
    for (const plugin of ['superpowers', 'other']) {
      const dir = path.join(root, plugin, 'brainstorming');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: brainstorming\ndescription: ${plugin}\n---\nBody of ${plugin}\n`);
    }
    const only = path.join(root, 'superpowers', 'writing-plans');
    fs.mkdirSync(only, { recursive: true });
    fs.writeFileSync(path.join(only, 'SKILL.md'), '---\nname: writing-plans\n---\nPlans\n');
    const context = {
      cwd: root,
      pluginSkills: [
        { plugin: 'superpowers', dir: path.join(root, 'superpowers', 'brainstorming') },
        { plugin: 'other', dir: path.join(root, 'other', 'brainstorming') },
        { plugin: 'superpowers', dir: only },
      ],
    } as any;
    expect((await manageSkillTool.execute({ action: 'load', name: 'superpowers:brainstorming' }, context)).content).toContain('Body of superpowers');
    expect((await manageSkillTool.execute({ action: 'load', name: 'writing-plans' }, context)).name).toBe('superpowers:writing-plans');
    await expect(manageSkillTool.execute({ action: 'load', name: 'brainstorming' }, context)).rejects.toThrow('Several skills');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
