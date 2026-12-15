import { afterEach, expect, test } from 'bun:test';
import { checkProvider, detectOmniRoute, migrateOmniRoutePreset, omniRouteCandidates, testTarget, upstreamMessage, OMNIROUTE_DEFAULT_URL } from '../src/server/provider-check.ts';

/** A local stand-in for OmniRoute: one key, a model list, and per-model behaviour. */
function mockGateway(options: { key?: string; models?: string[] | null; chat?: (model: string) => Response } = {}) {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const auth = request.headers.get('authorization');
      if (options.key && auth !== `Bearer ${options.key}`) {
        return Response.json({ error: { message: 'Invalid API key', type: 'invalid_request_error' } }, { status: 401 });
      }
      if (url.pathname === '/v1/models') {
        if (options.models === null) return new Response('Not found', { status: 404 });
        return Response.json({ object: 'list', data: (options.models ?? []).map(id => ({ id, object: 'model' })) });
      }
      if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
        const body = await request.json() as { model: string };
        if (options.chat) return options.chat(body.model);
        return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] });
      }
      return new Response('Not found', { status: 404 });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/v1`;
}

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

test('a working gateway passes every step and lists its models', async () => {
  const baseURL = mockGateway({ key: 'sk-good', models: ['auto/best-coding', 'openai/gpt-5'] });
  const check = await checkProvider({ baseURL: baseURL + '/', apiKey: 'sk-good', model: 'auto/best-coding' });
  expect(check.ok).toBe(true);
  expect(check.code).toBe('ok');
  expect(check.models).toEqual(['auto/best-coding', 'openai/gpt-5']);
  expect(check.steps.map(step => step.ok)).toEqual([true, true, true]);
  expect(check.message).toContain('auto/best-coding answered');
});

test('a wrong key is named as the problem, not the URL', async () => {
  const baseURL = mockGateway({ key: 'sk-good', models: ['auto/best-coding'] });
  const check = await checkProvider({ baseURL, apiKey: 'sk-wrong', model: 'auto/best-coding' });
  expect(check.code).toBe('auth');
  expect(check.steps.map(step => step.ok)).toEqual([true, false, null]);
  expect(check.message).toContain('Invalid API key');
  expect(check.message).not.toContain('sk-wrong');
  const missing = await checkProvider({ baseURL, apiKey: '', model: 'auto/best-coding' });
  expect(missing.code).toBe('auth');
  expect(missing.message).toContain('needs an API key');
});

test('nothing listening is "unreachable" with a hint to start OmniRoute', async () => {
  const baseURL = mockGateway({});
  servers.pop()!.stop(true);
  const check = await checkProvider({ baseURL, apiKey: 'x', model: 'm', timeoutMs: 3000 });
  expect(check.code).toBe('unreachable');
  expect(check.steps[0].ok).toBe(false);
  expect(check.hint).toContain('20128');
});

test('a model the gateway does not list is "model_missing"; a bad URL scheme is refused before any request', async () => {
  const baseURL = mockGateway({ models: ['auto/best-coding'], chat: () => Response.json({ error: { message: 'Model not found: nope/x' } }, { status: 404 }) });
  const check = await checkProvider({ baseURL, model: 'nope/x' });
  expect(check.code).toBe('model_missing');
  expect(check.steps.map(step => step.ok)).toEqual([true, true, false]);
  expect(check.message).toContain('Model not found');
  expect((await checkProvider({ baseURL: 'ftp://localhost:20128/v1', model: 'm' })).code).toBe('bad_url');
  expect((await checkProvider({ baseURL: 'not a url', model: 'm' })).code).toBe('bad_url');
});

test('quota and rate limits say the URL and key work', async () => {
  const baseURL = mockGateway({ models: ['auto/best-coding'], chat: () => Response.json({ error: { message: 'Quota exceeded for this account' } }, { status: 429 }) });
  const check = await checkProvider({ baseURL, model: 'auto/best-coding' });
  expect(check.code).toBe('rate_limited');
  expect(check.steps.map(step => step.ok)).toEqual([true, true, false]);
  expect(check.message).toContain('Quota exceeded');
});

test('a server without /models is judged by the chat request; a wrong path is "not_found"', async () => {
  const noList = mockGateway({ models: null });
  const ok = await checkProvider({ baseURL: noList, model: 'local-model' });
  expect(ok.code).toBe('ok');
  expect(ok.steps[0].detail).toContain('no model list');

  const root = mockGateway({ models: ['x'] }).replace(/\/v1$/, '/api');
  const wrong = await checkProvider({ baseURL: root, model: 'x' });
  expect(wrong.code).toBe('not_found');
  expect(wrong.hint).toContain('/v1');
});

test('provider errors behind the gateway are reported as such', async () => {
  const baseURL = mockGateway({ models: ['auto/best-coding'], chat: () => Response.json({ error: { message: 'All providers failed' } }, { status: 502 }) });
  const check = await checkProvider({ baseURL, model: 'auto/best-coding' });
  expect(check.code).toBe('server_error');
  expect(check.message).toContain('All providers failed');
});

test('detection finds a running gateway, notes one that wants a key, and skips closed ports', async () => {
  const open = mockGateway({ models: ['a', 'b'] });
  const locked = mockGateway({ key: 'k', models: ['a'] });
  const closed = mockGateway({});
  servers.pop()!.stop(true);
  const found = await detectOmniRoute([closed, open, locked], '');
  expect(found).toEqual([
    { baseURL: open, status: 'ok', models: 2 },
    { baseURL: locked, status: 'auth', models: 0 },
  ]);
});

test('OmniRoute is looked for on its default port unless the probe list is overridden', () => {
  expect(OMNIROUTE_DEFAULT_URL).toBe('http://localhost:20128/v1');
  expect(omniRouteCandidates({})[0]).toBe(OMNIROUTE_DEFAULT_URL);
  expect(omniRouteCandidates({ ALISA_OMNIROUTE_PROBE: 'http://127.0.0.1:1/v1, http://127.0.0.1:2/v1' })).toEqual(['http://127.0.0.1:1/v1', 'http://127.0.0.1:2/v1']);
});

test('a saved key is reused only for its own profile and server, never for a URL just typed', () => {
  const providers = [
    { id: 'omniroute', baseURL: 'http://localhost:20128/v1', apiKey: 'sk-omni', model: 'auto/best-coding' },
    { id: 'other', baseURL: 'https://gateway.example/v1', apiKey: 'sk-other', model: 'm' },
  ];
  // Editing a profile with the key field left blank.
  expect(testTarget({ providerId: 'omniroute', baseURL: 'http://localhost:20128/v1/' }, providers, 'omniroute')).toMatchObject({ apiKey: 'sk-omni', model: 'auto/best-coding' });
  // The same profile pointed somewhere else: no saved key goes there.
  expect(testTarget({ providerId: 'omniroute', baseURL: 'http://evil.example:20128/v1' }, providers, 'omniroute').apiKey).toBe('');
  // A new profile (no id) with a typed URL never borrows the active key.
  expect(testTarget({ baseURL: 'http://localhost:20128/v1' }, providers, 'omniroute')).toEqual({ baseURL: 'http://localhost:20128/v1', apiKey: '', model: '', profile: undefined });
  // A typed key is used as typed.
  expect(testTarget({ baseURL: 'http://x/v1', apiKey: ' sk-typed ' }, providers, 'omniroute').apiKey).toBe('sk-typed');
  // Nothing typed: the active profile as saved.
  expect(testTarget({}, providers, 'other')).toMatchObject({ baseURL: 'https://gateway.example/v1', apiKey: 'sk-other', model: 'm' });
});

test('only an untouched old OmniRoute preset moves to port 20128', () => {
  const untouched = [{ id: 'omniroute', baseURL: 'http://127.0.0.1:10009/v1', apiKey: '' }];
  expect(migrateOmniRoutePreset(untouched, OMNIROUTE_DEFAULT_URL)).toBe(true);
  expect(untouched[0].baseURL).toBe(OMNIROUTE_DEFAULT_URL);
  const withKey = [{ id: 'omniroute', baseURL: 'http://127.0.0.1:10009/v1', apiKey: 'sk' }];
  expect(migrateOmniRoutePreset(withKey, OMNIROUTE_DEFAULT_URL)).toBe(false);
  const custom = [{ id: 'omniroute', baseURL: 'http://127.0.0.1:9999/v1', apiKey: '' }];
  expect(migrateOmniRoutePreset(custom, OMNIROUTE_DEFAULT_URL)).toBe(false);
  expect(migrateOmniRoutePreset([{ id: 'omniroute', baseURL: 'http://127.0.0.1:10009/v1', apiKey: '' }], 'http://127.0.0.1:10009/v1')).toBe(false);
});

test('upstream messages come from OpenAI-style errors or the body', () => {
  expect(upstreamMessage('{"error":{"message":"Bad key"}}')).toBe('Bad key');
  expect(upstreamMessage('{"message":"Nope"}')).toBe('Nope');
  expect(upstreamMessage('<html>  Gateway   down </html>')).toBe('<html> Gateway down </html>');
});
