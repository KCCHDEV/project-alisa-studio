import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  HANDOFF_FILE,
  IntegrationsReader,
  applyEnvPatch,
  pluginDigest,
  routedOpenCodeModel,
  containerPath,
  projectKey,
  runtimeExecPlan,
  type Handoff,
} from '../src/server/integrations.ts';
import { discoverSkills } from '../src/core/skills.ts';
import { buildCliInvocation, requireCliAgent } from '../src/core/cli-agents.ts';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alisa-integrations-'));
  temps.push(dir);
  return dir;
}

function writeHandoff(dir: string, handoff: Handoff) {
  fs.writeFileSync(path.join(dir, HANDOFF_FILE), JSON.stringify(handoff));
}

function handoffFor(workspace: string, overrides: Partial<Handoff> = {}): Handoff {
  return {
    version: 1,
    pid: 4242,
    bridgeUrl: 'http://127.0.0.1:43111',
    bridgeError: null,
    updatedAt: Date.now(),
    projects: {
      [projectKey(workspace)]: {
        path: workspace,
        claudeCode: {
          mode: 'translate',
          model: 'auto/best-coding',
          smallModel: 'auto/fast',
          env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:43111', ANTHROPIC_AUTH_TOKEN: 'alisa-test', ANTHROPIC_MODEL: 'auto/best-coding' },
          unsetEnv: ['ANTHROPIC_API_KEY'],
        },
        runtime: { kind: 'docker', engine: 'docker', container: 'alisa-sbx-demo-1', mountPath: '/workspace', agentCommands: true },
      },
    },
    ...overrides,
  };
}

test('project keys follow the Rust normalisation rules', () => {
  expect(projectKey('C:/Users/Dev/App/', 'win32')).toBe('c:\\users\\dev\\app');
  expect(projectKey('C:\\', 'win32')).toBe('c:\\');
  expect(projectKey('  /home/dev/app//  ', 'linux')).toBe('/home/dev/app');
  expect(projectKey('/', 'linux')).toBe('/');
  expect(projectKey('/Home/Dev', 'darwin')).toBe('/Home/Dev');
});

test('claude routing is injected only for the configured project and only while the core runs', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const other = path.join(dir, 'other');
  let alive = true;
  const reader = new IntegrationsReader(dir, () => alive);
  expect(reader.claudeEnv(workspace)).toBeNull();

  writeHandoff(dir, handoffFor(workspace));
  const patch = reader.claudeEnv(workspace);
  expect(patch?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:43111');
  expect(patch && 'ANTHROPIC_API_KEY' in patch && patch.ANTHROPIC_API_KEY === undefined).toBe(true);
  expect(reader.claudeEnv(other)).toBeNull();

  // A dead bridge must not leave Claude Code pointing at a closed port.
  alive = false;
  expect(reader.claudeEnv(workspace)).toBeNull();
  const summary = reader.summary(workspace);
  expect(summary.coreRunning).toBe(false);
  expect(summary.claudeCode?.routed).toBe(false);
  expect(JSON.stringify(summary)).not.toContain('alisa-test');
});

test('direct mode routing does not depend on the bridge process', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const handoff = handoffFor(workspace);
  handoff.projects[projectKey(workspace)].claudeCode!.mode = 'direct';
  writeHandoff(dir, handoff);
  expect(new IntegrationsReader(dir, () => false).claudeEnv(workspace)?.ANTHROPIC_MODEL).toBe('auto/best-coding');
});

test('a corrupt hand-off file is ignored', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, HANDOFF_FILE), '{not json');
  const reader = new IntegrationsReader(dir, () => true);
  expect(reader.read()).toBeNull();
  expect(reader.summary(dir).runtime.kind).toBe('local');
});

test('env patches add and remove variables without touching the base', () => {
  const base = { KEEP: '1', ANTHROPIC_API_KEY: 'real-key' };
  const next = applyEnvPatch(base, { ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: 'http://x' });
  expect(next).toEqual({ KEEP: '1', ANTHROPIC_BASE_URL: 'http://x' });
  expect(base.ANTHROPIC_API_KEY).toBe('real-key');
  expect(applyEnvPatch(base, null)).toEqual(base);
});

test('sandbox plans map project folders into the container and refuse outside folders', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const runtime = handoffFor(workspace).projects[projectKey(workspace)].runtime;
  expect(containerPath(workspace, workspace)).toBe('/workspace');
  expect(containerPath(workspace, path.join(workspace, 'src', 'web'))).toBe('/workspace/src/web');
  expect(containerPath(workspace, path.join(dir, 'elsewhere'))).toBeNull();

  const plan = runtimeExecPlan(workspace, runtime, path.join(workspace, 'src'), 'npm test');
  expect(plan?.command).toBe('docker');
  expect(plan?.args).toEqual(['exec', '--interactive', '--workdir', '/workspace/src', 'alisa-sbx-demo-1', 'sh', '-lc', 'npm test']);
  expect(runtimeExecPlan(workspace, runtime, path.join(dir, 'worktree'), 'npm test')).toBeNull();
  expect(runtimeExecPlan(workspace, { kind: 'local', agentCommands: false }, workspace, 'ls')).toBeNull();
});

test('enabled plugins reach Claude Code as --plugin-dir and Alisa agents as skills, for that project only', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const other = path.join(dir, 'other');
  const pluginDir = path.join(dir, 'plugins', 'alisa-fixture');
  const skillDir = path.join(pluginDir, 'skills', 'hello-alisa');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: hello-alisa\ndescription: Says the check phrase\n---\nReply with ALISA_PLUGIN_SKILL_OK\n');
  fs.mkdirSync(path.join(pluginDir, '.claude-plugin'));
  fs.writeFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'alisa-fixture' }));
  const handoff = handoffFor(workspace);
  handoff.projects[projectKey(workspace)].plugins = [
    { name: 'alisa-fixture', dir: pluginDir, skillDirs: [skillDir], runsCode: false },
    // Removed since the hand-off was written: skipped.
    { name: 'gone', dir: path.join(dir, 'plugins', 'gone'), skillDirs: [], runsCode: true },
  ];
  writeHandoff(dir, handoff);
  // Plugins do not depend on the bridge process.
  const reader = new IntegrationsReader(dir, () => false);
  expect(reader.claudePluginArgs(workspace)).toEqual(['--plugin-dir', pluginDir]);
  expect(reader.claudePluginArgs(other)).toEqual([]);
  expect(reader.pluginSkills(workspace)).toEqual([{ plugin: 'alisa-fixture', dir: skillDir }]);
  expect(reader.summary(workspace).plugins).toEqual([{ name: 'alisa-fixture', runsCode: false }]);

  const skills = discoverSkills(workspace, reader.pluginSkills(workspace));
  const skill = skills.find(entry => entry.name === 'alisa-fixture:hello-alisa');
  expect(skill?.source).toBe('plugin: alisa-fixture');
  expect(skill?.description).toBe('Says the check phrase');
  expect(skill?.content).toContain('ALISA_PLUGIN_SKILL_OK');
  expect(discoverSkills(other).some(entry => entry.name.startsWith('alisa-fixture:'))).toBe(false);

  // Flags go before Claude Code's trailing prompt.
  const invocation = buildCliInvocation(requireCliAgent('claude'), { prompt: 'hi', cwd: workspace, yolo: true, extraArgs: reader.claudePluginArgs(workspace) });
  expect(invocation.args.indexOf('--plugin-dir')).toBeGreaterThan(-1);
  expect(invocation.args[invocation.args.indexOf('--plugin-dir') + 1]).toBe(pluginDir);
  expect(invocation.args.indexOf('--plugin-dir')).toBeLessThan(invocation.args.length - 1);
  expect(invocation.args.at(-1)).toBe(buildCliInvocation(requireCliAgent('claude'), { prompt: 'hi', cwd: workspace }).args.at(-1));
});

test('plugin digests match the Rust core byte for byte', () => {
  const dir = tempDir();
  const files: [string, string][] = [['a.txt', 'hello'], ['dir/b.md', 'x'], ['dir.txt', 'd'], ['Z.md', 'z'], ['ไทย.md', 'ก'], ['__pycache__/c.pyc', 'skipped'], ['dir/__pycache__/d.pyc', 'skipped']];
  for (const [file, text] of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  // Same value as folder_digest_has_a_fixed_definition in tests/plugins_store.rs.
  expect(pluginDigest(dir)).toBe('d7861872c5beb14b93d2a001c339f8f00fecc103af645ca92af3caaf963c4153');
});

function writePlugin(root: string, name: string, files: Record<string, string>) {
  const dir = path.join(root, 'plugins', name);
  for (const [file, text] of Object.entries({ '.claude-plugin/plugin.json': JSON.stringify({ name }), ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

test('plugins that come with Alisa load in every project, with their always-on rules', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const other = path.join(dir, 'other');
  const caveman = writePlugin(dir, 'caveman', {
    'hooks/hooks.json': '{"hooks":{}}',
    'skills/caveman/SKILL.md': '---\nname: caveman\ndescription: terse\n---\n\nTalk like caveman. Few word.\n',
  });
  const own = writePlugin(dir, 'notes', { 'skills/n/SKILL.md': '---\nname: n\n---\nNotes\n' });
  const handoff = handoffFor(workspace, {
    plugins: [{ name: 'caveman', dir: caveman, skillDirs: [path.join(caveman, 'skills', 'caveman')], runsCode: true, digest: pluginDigest(caveman), alwaysSkill: path.join(caveman, 'skills', 'caveman') }],
  });
  handoff.projects[projectKey(workspace)].plugins = [
    { name: 'notes', dir: own, skillDirs: [], runsCode: false },
    // The same name as a bundled one is not loaded twice.
    { name: 'caveman', dir: caveman, skillDirs: [], runsCode: true, digest: pluginDigest(caveman) },
  ];
  writeHandoff(dir, handoff);
  const reader = new IntegrationsReader(dir, () => true);
  expect(reader.plugins(workspace).map(plugin => plugin.name)).toEqual(['caveman', 'notes']);
  expect(reader.plugins(other).map(plugin => plugin.name)).toEqual(['caveman']);
  expect(reader.claudePluginArgs(other)).toEqual(['--plugin-dir', caveman]);
  expect(reader.summary(other).plugins).toEqual([{ name: 'caveman', runsCode: true, alwaysOn: true }]);

  // Front matter is dropped; the rules go to Alisa's agent in every project.
  expect(reader.alwaysOnRules(other)).toEqual([{ name: 'caveman:caveman', content: 'Talk like caveman. Few word.' }]);

  // An edited hook drops it everywhere until the core installs it again.
  fs.writeFileSync(path.join(caveman, 'hooks', 'hooks.json'), '{"hooks":{"x":1}}');
  expect(reader.plugins(other)).toEqual([]);
  expect(reader.alwaysOnRules(other)).toEqual([]);
});

test('an always-on skill outside its plugin folder is ignored', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const plugin = writePlugin(dir, 'odd', {});
  const outside = path.join(dir, 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'SKILL.md'), 'secret');
  writeHandoff(dir, handoffFor(workspace, { plugins: [{ name: 'odd', dir: plugin, skillDirs: [], runsCode: false, alwaysSkill: outside }] }));
  expect(new IntegrationsReader(dir, () => true).alwaysOnRules(workspace)).toEqual([]);
});

test('agents-wide routing reaches Codex and OpenCode runs with the key from Alisa, not from the hand-off', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const other = path.join(dir, 'other');
  const config = JSON.stringify({ provider: { alisa: { options: { baseURL: 'http://localhost:20128/v1', apiKey: '{env:OMNIROUTE_API_KEY}' } } }, model: 'alisa/auto/best-coding' });
  writeHandoff(dir, handoffFor(workspace, {
    agents: {
      provider: 'OmniRoute',
      providerId: 'omniroute',
      keyVar: 'OMNIROUTE_API_KEY',
      model: 'auto/best-coding',
      claudeCode: { mode: 'translate', model: 'auto/best-coding', smallModel: 'auto/best-coding', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:43111', ANTHROPIC_AUTH_TOKEN: 'alisa-shared' }, unsetEnv: ['ANTHROPIC_API_KEY'] },
      codex: { args: ['-c', 'model_provider=alisa', '-c', 'model=auto/best-coding'], env: {} },
      opencode: { args: [], env: { OPENCODE_CONFIG_CONTENT: config } },
      error: null,
    },
  }));
  const keys: Record<string, string> = { omniroute: 'sk-from-alisa' };
  const reader = new IntegrationsReader(dir, () => true);

  const codex = reader.agentLaunch('codex', id => keys[id]);
  expect(codex?.args).toEqual(['-c', 'model_provider=alisa', '-c', 'model=auto/best-coding']);
  expect(codex?.env).toEqual({ OMNIROUTE_API_KEY: 'sk-from-alisa' });
  const opencode = reader.agentLaunch('opencode', id => keys[id]);
  expect(opencode?.env.OPENCODE_CONFIG_CONTENT).toBe(config);
  expect(opencode?.env.OMNIROUTE_API_KEY).toBe('sk-from-alisa');
  // A keyless local gateway still gets a value, which OpenCode's {env:} needs.
  expect(reader.agentLaunch('codex', () => undefined)?.env.OMNIROUTE_API_KEY).toBe('alisa-local');
  expect(reader.agentLaunch('gemini', id => keys[id])).toBeNull();

  // Codex flags go after `exec`, before its own flags and the prompt on stdin.
  const invocation = buildCliInvocation(requireCliAgent('codex'), { prompt: 'hi', cwd: workspace, extraArgs: codex!.args });
  expect(invocation.args.slice(0, 5)).toEqual(['exec', '-c', 'model_provider=alisa', '-c', 'model=auto/best-coding']);
  expect(invocation.stdin).toBe('hi');

  // Claude Code: the project's own routing wins; elsewhere the shared one applies.
  expect(reader.claudeEnv(workspace)?.ANTHROPIC_AUTH_TOKEN).toBe('alisa-test');
  expect(reader.claudeEnv(other)?.ANTHROPIC_AUTH_TOKEN).toBe('alisa-shared');
  expect(reader.summary(other).agents).toEqual({ provider: 'OmniRoute', model: 'auto/best-coding', error: null, claude: true, codex: true, opencode: true });
  expect(JSON.stringify(reader.summary(other))).not.toContain('sk-from-alisa');

  // A routed OpenCode run with an explicit model gets the gateway's prefix.
  expect(routedOpenCodeModel('auto/best-coding')).toBe('alisa/auto/best-coding');
  expect(routedOpenCodeModel('alisa/openai/gpt-5')).toBe('alisa/openai/gpt-5');
  expect(routedOpenCodeModel(' ')).toBeUndefined();

  // A Claude Code problem does not stop Codex; a broken gateway (as the core
  // writes it: no provider, no launches) injects nothing.
  writeHandoff(dir, handoffFor(workspace, { agents: { provider: 'OmniRoute', providerId: 'omniroute', keyVar: 'OMNIROUTE_API_KEY', model: 'm', error: 'Claude Code: bridge is not running', codex: { args: ['-c', 'x=y'], env: {} } } }));
  expect(reader.agentLaunch('codex', id => keys[id])?.args).toEqual(['-c', 'x=y']);
  writeHandoff(dir, handoffFor(workspace, { agents: { provider: '', providerId: '', keyVar: 'OMNIROUTE_API_KEY', model: '', error: 'Provider OmniRoute has no model', claudeCode: null, codex: null, opencode: null } }));
  expect(reader.agentLaunch('codex', id => keys[id])).toBeNull();
  writeHandoff(dir, handoffFor(workspace));
  expect(reader.agentLaunch('codex', id => keys[id])).toBeNull();
  expect(reader.claudeEnv(other)).toBeNull();
});

test('plugins changed after the hand-off are checked again before each spawn', () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'project');
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const notes = path.join(dir, 'plugins', 'notes');
  write(path.join(notes, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'notes' }));
  write(path.join(notes, 'skills', 'n', 'SKILL.md'), '---\nname: n\n---\nNotes\n');
  const hooked = path.join(dir, 'plugins', 'hooked');
  write(path.join(hooked, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hooked' }));
  write(path.join(hooked, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {} }));
  write(path.join(hooked, 'hooks', 'check.py'), 'print(1)\n');
  const handoff = handoffFor(workspace);
  handoff.projects[projectKey(workspace)].plugins = [
    { name: 'notes', dir: notes, skillDirs: [], runsCode: false, digest: pluginDigest(notes) },
    { name: 'hooked', dir: hooked, skillDirs: [], runsCode: true, digest: pluginDigest(hooked) },
  ];
  writeHandoff(dir, handoff);
  const reader = new IntegrationsReader(dir, () => true);
  const names = () => reader.plugins(workspace).map(plugin => plugin.name);
  expect(names()).toEqual(['notes', 'hooked']);

  // Bytecode caches and notes do not count.
  write(path.join(notes, 'skills', 'n', 'scripts', '__pycache__', 'x.pyc'), 'cache');
  write(path.join(notes, 'skills', 'n', 'notes.md'), 'more');
  write(path.join(hooked, 'hooks', '__pycache__', 'check.cpython-312.pyc'), 'cache');
  expect(names()).toEqual(['notes', 'hooked']);

  // An instruction-only plugin that now has a hook, and an edited hook script, are dropped.
  write(path.join(notes, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {} }));
  write(path.join(hooked, 'hooks', 'check.py'), 'print(2)\n');
  expect(names()).toEqual([]);
  expect(reader.claudePluginArgs(workspace)).toEqual([]);
});
