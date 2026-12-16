// Agents that were running when Alisa closed, so a tab can offer to resume
// them. Terminals live in the app's process and end with it; the record of
// which agent ran where (and with which launch options) is kept here.

import type { TerminalAgent } from './core-api';
import { readSetting, writeSetting } from './agent-workspace';

export interface AgentRecord {
  /** The terminal session that ran it. */
  id: string;
  owner: string;
  agent: string;
  label: string;
  options: string[];
  startedAt: number;
}

/** Agent sessions started from this app and not ended yet. */
export const RUNNING_AGENTS_KEY = 'alisa.runningAgents';
/** Agent sessions that were running when the app last closed. */
export const INTERRUPTED_AGENTS_KEY = 'alisa.interruptedAgents';
/** An offer to resume is dropped after a week. */
export const INTERRUPTED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 40;

function isRecord(value: any): value is AgentRecord {
  return value && typeof value === 'object'
    && typeof value.id === 'string' && typeof value.owner === 'string'
    && typeof value.agent === 'string' && typeof value.label === 'string'
    && Array.isArray(value.options) && value.options.every((item: unknown) => typeof item === 'string')
    && typeof value.startedAt === 'number';
}

export function readRecords(key: string): AgentRecord[] {
  try {
    const parsed = JSON.parse(readSetting(key) || '[]');
    return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
  } catch {
    return [];
  }
}

export function writeRecords(key: string, records: AgentRecord[]) {
  writeSetting(key, JSON.stringify(records.slice(-MAX_RECORDS)));
}

/**
 * After the core listed its live sessions: the saved ones it no longer has did
 * not survive (the app was closed), the rest still run.
 */
export function splitInterrupted(saved: AgentRecord[], liveIds: Set<string>): { running: AgentRecord[]; interrupted: AgentRecord[] } {
  return {
    running: saved.filter(record => liveIds.has(record.id)),
    interrupted: saved.filter(record => !liveIds.has(record.id)),
  };
}

/** One offer per agent and tab (the newest), none older than a week. */
export function mergeInterrupted(existing: AgentRecord[], added: AgentRecord[], now: number): AgentRecord[] {
  const byKey = new Map<string, AgentRecord>();
  for (const record of [...existing, ...added]) {
    if (now - record.startedAt > INTERRUPTED_MAX_AGE_MS) continue;
    const key = `${record.owner}\n${record.agent}`;
    const previous = byKey.get(key);
    if (!previous || previous.startedAt <= record.startedAt) byKey.set(key, record);
  }
  return [...byKey.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/**
 * How to start an agent again: its safe launch options, plus its "continue
 * the last conversation" option when it has one. A mode that skips approvals
 * is never restored; it is named so the user can choose it again.
 */
export function resumePlan(agent: TerminalAgent | undefined, saved: string[]): { options: string[]; continues: boolean; dropped: string[] } {
  const catalog = agent?.options ?? [];
  const kept = saved.filter(id => catalog.some(option => option.id === id && !option.danger && option.group !== 'session'));
  const dropped = saved.map(id => catalog.find(option => option.id === id)).filter(option => option?.danger).map(option => option!.label);
  const resume = catalog.find(option => option.group === 'session' && !option.danger);
  return { options: resume ? [...kept, resume.id] : kept, continues: Boolean(resume), dropped };
}
