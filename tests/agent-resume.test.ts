import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { TerminalAgent } from '../src/web/core-api.ts';
import {
  INTERRUPTED_MAX_AGE_MS,
  mergeInterrupted,
  readRecords,
  resumePlan,
  splitInterrupted,
  writeRecords,
  type AgentRecord,
} from '../src/web/agent-resume.ts';

const record = (id: string, owner: string, agent: string, startedAt: number, options: string[] = []): AgentRecord => ({ id, owner, agent, label: agent, options, startedAt });

const claude = {
  id: 'claude', label: 'Claude Code', vendor: 'Anthropic', command: 'claude', docs: '', installed: true, takesTask: true, install: null, installMissing: null,
  options: [
    { id: 'plan', group: 'mode', label: 'Plan mode', hint: '', args: ['--permission-mode', 'plan'], danger: false },
    { id: 'bypass', group: 'mode', label: 'Bypass permissions', hint: '', args: ['--dangerously-skip-permissions'], danger: true },
    { id: 'continue', group: 'session', label: 'Continue last chat', hint: '', args: ['--continue'], danger: false },
  ],
} as unknown as TerminalAgent;
const codex = { ...claude, id: 'codex', label: 'Codex', options: [{ id: 'full-auto', group: 'mode', label: 'Full auto', hint: '', args: ['--full-auto'], danger: false }] } as unknown as TerminalAgent;

describe('agents interrupted by closing the app', () => {
  const store = new Map<string, string>();
  const hadWindow = typeof (globalThis as any).window !== 'undefined';
  beforeAll(() => {
    if (!hadWindow) (globalThis as any).window = { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } };
  });
  afterAll(() => { if (!hadWindow) delete (globalThis as any).window; });

  test('sessions the core no longer lists were interrupted; the rest still run', () => {
    const saved = [record('s1', 'worktree:a', 'claude', 1), record('s2', 'worktree:b', 'codex', 2)];
    expect(splitInterrupted(saved, new Set(['s2']))).toEqual({ running: [saved[1]], interrupted: [saved[0]] });
    expect(splitInterrupted(saved, new Set())).toEqual({ running: [], interrupted: saved });
  });

  test('one offer per agent and tab, the newest, and none older than a week', () => {
    const now = 10 * INTERRUPTED_MAX_AGE_MS;
    const old = record('old', 'worktree:a', 'claude', now - INTERRUPTED_MAX_AGE_MS - 1);
    const first = record('s1', 'worktree:a', 'claude', now - 100);
    const second = record('s2', 'worktree:a', 'claude', now - 50);
    const other = record('s3', 'worktree:a', 'codex', now - 75);
    expect(mergeInterrupted([old, first], [second, other], now).map(item => item.id)).toEqual(['s3', 's2']);
  });

  test('resuming keeps safe modes, adds continue when the agent has it, never restores a bypass', () => {
    expect(resumePlan(claude, ['plan'])).toEqual({ options: ['plan', 'continue'], continues: true, dropped: [] });
    expect(resumePlan(claude, ['bypass', 'continue'])).toEqual({ options: ['continue'], continues: true, dropped: ['Bypass permissions'] });
    expect(resumePlan(codex, ['full-auto', 'gone'])).toEqual({ options: ['full-auto'], continues: false, dropped: [] });
    expect(resumePlan(undefined, ['plan'])).toEqual({ options: [], continues: false, dropped: [] });
  });

  test('records survive a round trip and bad data is ignored', () => {
    writeRecords('test.records', [record('s1', 'worktree:a', 'claude', 5, ['plan'])]);
    expect(readRecords('test.records')).toEqual([record('s1', 'worktree:a', 'claude', 5, ['plan'])]);
    store.set('test.records', JSON.stringify([{ id: 1 }, record('s2', 'o', 'codex', 1), 'x']));
    expect(readRecords('test.records').map(item => item.id)).toEqual(['s2']);
    store.set('test.records', '{not json');
    expect(readRecords('test.records')).toEqual([]);
  });
});
