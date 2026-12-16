import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  AGENT_OPTIONS_KEY,
  dangerousOptions,
  defaultAgent,
  isMainOwner,
  mainOwner,
  orderAgents,
  orphanedOwners,
  ownedBy,
  ownerFolderKey,
  installingAgents,
  closeWorktreeWarnings,
  fanOutTitles,
  INSTALL_MAX_MS,
  INSTALL_START_GRACE_MS,
  projectSwitchWarning,
  rememberedOptions,
  rememberOptions,
  tabOwner,
  titleFromTask,
  toggleOption,
} from '../src/web/agent-workspace.ts';
import type { AgentOption, TerminalAgent } from '../src/web/core-api.ts';

const agent = (id: string, installed: boolean, takesTask = false): TerminalAgent => ({ id, label: id, command: id, installed, takesTask });

const option = (id: string, group: string, danger = false): AgentOption => ({ id, group, label: id, hint: id, args: [`--${id}`], danger });
const claude: TerminalAgent = {
  ...agent('claude', true, true),
  options: [option('accept-edits', 'mode'), option('plan', 'mode'), option('bypass', 'mode', true), option('continue', 'session')],
};

// localStorage for the remembered options, as the webview has it. Only while
// these tests run: other test files load code that treats a `window` as a browser.
const store = new Map<string, string>();
const hadWindow = 'window' in globalThis;
beforeAll(() => {
  if (!hadWindow) {
    (globalThis as any).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
      },
    };
  }
});
afterAll(() => { if (!hadWindow) delete (globalThis as any).window; });
afterEach(() => store.clear());

describe('agent workspace helpers', () => {
  test('the main checkout owner names its project, in one spelling per folder', () => {
    expect(mainOwner('C:\\code\\a')).toBe('worktree:main@c:/code/a');
    // The config, git and the UI spell the same Windows folder differently.
    expect(mainOwner('C:/Code/A/')).toBe(mainOwner('c:\\code\\a'));
    expect(mainOwner('C:\\code\\a')).not.toBe(mainOwner('C:\\code\\b'));
    // Elsewhere case matters.
    expect(ownerFolderKey('/srv/App')).toBe('/srv/App');
    expect(tabOwner('main', '/p')).toBe('worktree:main@/p');
    expect(tabOwner('wt-1', '/p')).toBe('worktree:wt-1');
    expect(isMainOwner(mainOwner('/p'))).toBe(true);
    expect(isMainOwner('worktree:main')).toBe(true);
    expect(isMainOwner('worktree:wt-1')).toBe(false);
    expect(isMainOwner('studio')).toBe(false);
  });

  test('sessions from before owners named their project stay in the main tab and are never closed', () => {
    const main = mainOwner('/p');
    expect(ownedBy('worktree:main', main)).toBe(true);
    expect(ownedBy(main, main)).toBe(true);
    expect(ownedBy('worktree:main', 'worktree:wt-1')).toBe(false);
    expect(ownedBy(mainOwner('/q'), main)).toBe(false);
    const owners = ['worktree:main', main, 'worktree:wt-1', 'worktree:gone', mainOwner('/old'), 'studio', 'worktree:gone'];
    expect(orphanedOwners(owners, [main, 'worktree:wt-1'])).toEqual(['worktree:gone', mainOwner('/old')]);
  });

  test('installed agents come first, the last one used leading', () => {
    const list = [agent('claude', true), agent('codex', false), agent('opencode', true), agent('gemini', false)];
    expect(orderAgents(list).map(item => item.id)).toEqual(['claude', 'opencode', 'codex', 'gemini']);
    expect(orderAgents(list, 'opencode').map(item => item.id)).toEqual(['opencode', 'claude', 'codex', 'gemini']);
    // A last-used agent that is no longer installed does not jump ahead.
    expect(orderAgents(list, 'codex').map(item => item.id)).toEqual(['claude', 'opencode', 'codex', 'gemini']);
  });

  test('the new-agent form preselects the last agent only while it is installed', () => {
    const list = [agent('claude', true), agent('codex', true), agent('gemini', false)];
    expect(defaultAgent(list, 'codex')).toBe('codex');
    expect(defaultAgent(list, 'gemini')).toBe('claude');
    expect(defaultAgent(list, null)).toBe('claude');
    expect(defaultAgent([agent('gemini', false)], 'gemini')).toBe('');
  });

  test('a worktree title is the first line of the task, cut at a word near 60 characters', () => {
    expect(titleFromTask('  Fix the login bug  ')).toBe('Fix the login bug');
    expect(titleFromTask('Fix the login bug\nThe session cookie expires too early')).toBe('Fix the login bug');
    expect(titleFromTask('')).toBe('');
    const long = 'Rewrite the settings page so every section saves on its own and shows what changed';
    const title = titleFromTask(long);
    expect(title.endsWith('…')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(61);
    expect(long.startsWith(title.slice(0, -1))).toBe(true);
    expect(title.slice(0, -1).endsWith(' ')).toBe(false);
    // No space to cut at: a hard cut.
    expect(titleFromTask('x'.repeat(80))).toBe(`${'x'.repeat(60)}…`);
  });

  test('one launch option per group, and a second click clears it', () => {
    expect(toggleOption(claude, [], 'plan')).toEqual(['plan']);
    expect(toggleOption(claude, ['plan'], 'bypass')).toEqual(['bypass']);
    expect(toggleOption(claude, ['bypass'], 'continue')).toEqual(['bypass', 'continue']);
    expect(toggleOption(claude, ['bypass', 'continue'], 'bypass')).toEqual(['continue']);
    expect(toggleOption(claude, ['plan'], 'no-such-option')).toEqual(['plan']);
    expect(toggleOption(undefined, [], 'plan')).toEqual([]);
    expect(dangerousOptions(claude, ['bypass', 'continue']).map(item => item.id)).toEqual(['bypass']);
    expect(dangerousOptions(claude, ['plan'])).toEqual([]);
  });

  test('one task for several agents gets one title per agent', () => {
    expect(fanOutTitles('Fix login', ['Claude Code'])).toEqual(['Fix login']);
    expect(fanOutTitles('Fix login', ['Claude Code', 'Codex'])).toEqual(['Fix login · Claude Code', 'Fix login · Codex']);
    expect(fanOutTitles('Fix login', ['Codex', 'Codex'])).toEqual(['Fix login · Codex', 'Fix login · Codex 2']);
    expect(fanOutTitles('Fix login', [])).toEqual([]);
  });

  test('closing a worktree says what would be lost, and waits for a running Alisa agent', () => {
    const record = (dirtyCount: number, ahead: number) => ({ branch: 'alisa/fix', baseRef: 'main', status: { dirtyCount, ahead } });
    expect(closeWorktreeWarnings(record(0, 0), { terminalAgents: [], alisaRunning: false, deleteBranch: false })).toEqual({ warnings: [] });
    const risky = closeWorktreeWarnings(record(2, 1), { terminalAgents: ['Claude Code'], alisaRunning: false, deleteBranch: false });
    expect(risky.warnings).toEqual([
      '2 uncommitted changes will be lost. Commit them in Changes first to keep them.',
      '1 commit on alisa/fix is not merged into main. The branch is kept, so you can merge later.',
      'Claude Code is running here and will be stopped.',
    ]);
    expect(closeWorktreeWarnings(record(0, 3), { terminalAgents: [], alisaRunning: false, deleteBranch: true }).warnings)
      .toEqual(['3 commits on alisa/fix are not merged into main and will be lost with the branch.']);
    expect(closeWorktreeWarnings(record(0, 0), { terminalAgents: [], alisaRunning: true, deleteBranch: false }).blocked).toContain('Stop it first');
    // A folder git forgot is never "safe to close": its leftovers get deleted.
    expect(closeWorktreeWarnings({ ...record(0, 0), orphaned: true }, { terminalAgents: [], alisaRunning: false, deleteBranch: false }).warnings)
      .toEqual(['Git no longer tracks this folder. The files left in it will be deleted.']);
  });

  test('an install counts as running while busy or just started, never forever', () => {
    const now = 1_000_000_000;
    const session = (install: string, ageMs: number, status: string | null, ended?: string) => ({ info: { install, startedAt: now - ageMs }, status, ended });
    const missing = [agent('gemini', false), agent('codex', false)];
    expect(installingAgents([session('gemini', 5_000, 'idle')], missing, now)).toEqual(['gemini']);
    expect(installingAgents([session('gemini', INSTALL_START_GRACE_MS + 1, 'working')], missing, now)).toEqual(['gemini']);
    // Quiet after the grace: the installer finished (or failed) and Install is offered again.
    expect(installingAgents([session('gemini', INSTALL_START_GRACE_MS + 1, 'idle')], missing, now)).toEqual([]);
    expect(installingAgents([session('gemini', INSTALL_MAX_MS + 1, 'working')], missing, now)).toEqual([]);
    expect(installingAgents([session('gemini', 1_000, 'working', 'exit 1')], missing, now)).toEqual([]);
    // Found on PATH: done.
    expect(installingAgents([session('gemini', 1_000, 'working')], [agent('gemini', true)], now)).toEqual([]);
    expect(installingAgents([session('codex', 1_000, 'working'), session('codex', 2_000, 'working')], missing, now)).toEqual(['codex']);
    expect(installingAgents([{ info: { install: null, startedAt: now }, status: 'working' }], missing, now)).toEqual([]);
  });

  test('switching project asks first only when agents of this project are running', () => {
    const entry = (owner: string, agentId: string | null, ended?: string) => ({ info: { owner, agent: agentId, label: agentId ? `${agentId} label` : null }, ended });
    expect(projectSwitchWarning([])).toBeNull();
    expect(projectSwitchWarning([entry('worktree:wt', null), entry('studio', 'claude'), entry('worktree:wt', 'codex', 'exit 0')])).toBeNull();
    const warning = projectSwitchWarning([entry(mainOwner('/p'), 'claude'), entry('worktree:wt', 'codex')]);
    expect(warning).toContain('2 agents are running');
    expect(warning).toContain('claude label, codex label');
  });

  test('a safe permission mode is remembered per agent; bypass and continue are chosen again each time', () => {
    rememberOptions(claude, ['bypass', 'continue']);
    expect(rememberedOptions(claude)).toEqual([]);
    rememberOptions(claude, ['plan', 'continue']);
    expect(rememberedOptions(claude)).toEqual(['plan']);
    expect(rememberedOptions(agent('codex', true))).toEqual([]);
    // A hand-edited or stale entry is cleaned up: unknown ids and danger dropped, one per group.
    store.set(AGENT_OPTIONS_KEY, JSON.stringify({ claude: ['plan', 'accept-edits', 'bypass', 'continue', 'gone', 7] }));
    expect(rememberedOptions(claude)).toEqual(['accept-edits']);
    store.set(AGENT_OPTIONS_KEY, 'not json');
    expect(rememberedOptions(claude)).toEqual([]);
  });
});
