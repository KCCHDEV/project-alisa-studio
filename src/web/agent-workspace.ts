import type { TerminalAgent } from './core-api';

/** localStorage: the agent last started from a launcher, offered first next time. */
export const LAST_AGENT_KEY = 'alisa.lastAgent';

/**
 * Owner used for the main checkout before owners named their project. Sessions
 * started under it are shown in the main tab and never closed automatically.
 */
export const LEGACY_MAIN_OWNER = 'worktree:main';

/**
 * One spelling per folder, for terminal owners only: the same path from the
 * config, git or the UI must give the same owner. Not the server's
 * `projectKey` (which must match Rust's `project_key_for`).
 */
export function ownerFolderKey(project: string, windows = isWindowsPath(project)): string {
  const slashes = project.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return windows ? slashes.toLowerCase() : slashes;
}

function isWindowsPath(project: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(project.trim()) || project.includes('\\');
}

/**
 * Owner of the main checkout's terminals. It names the project, so after a
 * switch the old project's shells are not shown as the new one's (and the
 * workspace closes them like any other owner it no longer has a tab for).
 */
export function mainOwner(project: string): string {
  return `worktree:main@${ownerFolderKey(project)}`;
}

export function isMainOwner(owner: string): boolean {
  return owner === LEGACY_MAIN_OWNER || owner.startsWith('worktree:main@');
}

/** The terminal owner behind an agent tab: `main` or a worktree id. */
export function tabOwner(tabId: string, project: string): string {
  return tabId === 'main' ? mainOwner(project) : `worktree:${tabId}`;
}

/** Whether a session belongs to the tab with this owner (the main tab also shows legacy sessions). */
export function ownedBy(sessionOwner: string, owner: string): boolean {
  return sessionOwner === owner || (owner.startsWith('worktree:main@') && sessionOwner === LEGACY_MAIN_OWNER);
}

/**
 * Owners whose terminals the workspace may close because no tab shows them any
 * more (a removed worktree, a project you left). Never the legacy main owner,
 * and nothing that is not a workspace owner (`studio`…).
 */
export function orphanedOwners(sessionOwners: string[], tabOwners: string[]): string[] {
  const known = new Set(tabOwners);
  return [...new Set(sessionOwners)].filter(owner => owner.startsWith('worktree:') && owner !== LEGACY_MAIN_OWNER && !known.has(owner));
}

/**
 * The question to ask before opening another project while this one's agents
 * run (the switch closes their terminals), or null when nothing would stop.
 */
export function projectSwitchWarning(entries: Array<{ info: { owner: string; agent?: string | null; label?: string | null }; ended?: unknown }>): string | null {
  const live = entries.filter(entry => entry.info.owner.startsWith('worktree:') && entry.info.agent && !entry.ended);
  if (!live.length) return null;
  const names = live.map(entry => entry.info.label ?? entry.info.agent).join(', ');
  return `${live.length} agent${live.length === 1 ? ' is' : 's are'} running in this project (${names}). Opening another project stops ${live.length === 1 ? 'it' : 'them'}. Continue?`;
}

/**
 * What closing a worktree tab would lose, said before it happens (the removal
 * is forced: uncommitted work is gone). `blocked` when an Alisa run still
 * works there.
 */
export function closeWorktreeWarnings(
  record: { branch: string; baseRef?: string | null; orphaned?: boolean; status: { dirtyCount: number; ahead: number } },
  options: { terminalAgents: string[]; alisaRunning: boolean; deleteBranch: boolean },
): { warnings: string[]; blocked?: string } {
  const warnings: string[] = [];
  const { dirtyCount, ahead } = record.status;
  // Git forgot it (a removal it could not finish): its counts say nothing.
  if (record.orphaned) warnings.push('Git no longer tracks this folder. The files left in it will be deleted.');
  const base = record.baseRef || 'the base branch';
  if (dirtyCount > 0) warnings.push(`${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'} will be lost. Commit them in Changes first to keep them.`);
  if (ahead > 0) {
    warnings.push(options.deleteBranch
      ? `${ahead} commit${ahead === 1 ? '' : 's'} on ${record.branch} ${ahead === 1 ? 'is' : 'are'} not merged into ${base} and will be lost with the branch.`
      : `${ahead} commit${ahead === 1 ? '' : 's'} on ${record.branch} ${ahead === 1 ? 'is' : 'are'} not merged into ${base}. The branch is kept, so you can merge later.`);
  }
  if (options.terminalAgents.length) warnings.push(`${options.terminalAgents.join(', ')} ${options.terminalAgents.length === 1 ? 'is' : 'are'} running here and will be stopped.`);
  return options.alisaRunning ? { warnings, blocked: 'An Alisa agent is still working in this worktree. Stop it first.' } : { warnings };
}

/** An installer counts as running this long after it starts, even before it prints. */
export const INSTALL_START_GRACE_MS = 20_000;
/** After this an install is not waited for any more (Look again still works). */
export const INSTALL_MAX_MS = 15 * 60_000;

/**
 * Agents still being installed in these sessions. The install's shell stays
 * open after the command, so running means busy (or just started), for at most
 * INSTALL_MAX_MS; an agent that is found counts as done.
 */
export function installingAgents(
  sessions: Array<{ info: { install?: string | null; startedAt: number }; ended?: unknown; status?: string | null }>,
  agents: TerminalAgent[] | null,
  now: number,
): string[] {
  const ids = sessions
    .filter(entry => {
      if (!entry.info.install || entry.ended) return false;
      const age = now - entry.info.startedAt;
      return age < INSTALL_MAX_MS && (entry.status === 'working' || age < INSTALL_START_GRACE_MS);
    })
    .map(entry => entry.info.install as string)
    .filter(id => !agents?.find(agent => agent.id === id)?.installed);
  return [...new Set(ids)];
}

/** Installed agents first, the one used last leading them; then those not on PATH, in list order. */
export function orderAgents(agents: TerminalAgent[], last?: string | null): TerminalAgent[] {
  const rank = (agent: TerminalAgent) => agent.installed ? (agent.id === last ? 0 : 1) : 2;
  return agents
    .map((agent, index) => ({ agent, index }))
    .sort((a, b) => rank(a.agent) - rank(b.agent) || a.index - b.index)
    .map(item => item.agent);
}

/** The agent a new-agent form starts with: the last one used if it is still installed, else the first installed. */
export function defaultAgent(agents: TerminalAgent[], last?: string | null): string {
  const installed = agents.filter(agent => agent.installed);
  return installed.find(agent => agent.id === last)?.id ?? installed[0]?.id ?? '';
}

/** A worktree title from a task: its first line, cut near 60 characters at a word. */
/**
 * Worktree titles when one task goes to several agents (to compare them):
 * the task's title, then each agent's name, so tabs and branches differ.
 */
export function fanOutTitles(base: string, labels: string[]): string[] {
  if (labels.length <= 1) return labels.map(() => base);
  const seen = new Map<string, number>();
  return labels.map(label => {
    const count = (seen.get(label) ?? 0) + 1;
    seen.set(label, count);
    return `${base} · ${label}${count > 1 ? ` ${count}` : ''}`;
  });
}

export function titleFromTask(task: string): string {
  const line = task.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  const space = cut.lastIndexOf(' ');
  return `${(space >= 30 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The options after clicking one: it replaces the other choice of its group,
 * and clicking a chosen option clears it.
 */
export function toggleOption(agent: TerminalAgent | undefined, chosen: string[], optionId: string): string[] {
  const option = agent?.options?.find(item => item.id === optionId);
  if (!agent || !option) return chosen;
  if (chosen.includes(optionId)) return chosen.filter(id => id !== optionId);
  const sameGroup = new Set((agent.options ?? []).filter(item => item.group === option.group).map(item => item.id));
  return [...chosen.filter(id => !sameGroup.has(id)), optionId];
}

/** Chosen options that let the agent act without asking. */
export function dangerousOptions(agent: TerminalAgent | undefined, chosen: string[]) {
  return (agent?.options ?? []).filter(option => option.danger && chosen.includes(option.id));
}

/**
 * localStorage: the permission mode last used per agent. Only a safe mode: a
 * bypass is chosen again each time, and so is continuing the last chat (a new
 * worktree has none to continue).
 */
export const AGENT_OPTIONS_KEY = 'alisa.agentOptions';

function rememberable(agent: TerminalAgent): Set<string> {
  return new Set((agent.options ?? []).filter(option => !option.danger && option.group === 'mode').map(option => option.id));
}

export function rememberedOptions(agent: TerminalAgent | undefined): string[] {
  if (!agent?.options?.length) return [];
  try {
    const saved = JSON.parse(readSetting(AGENT_OPTIONS_KEY) || '{}')?.[agent.id];
    if (!Array.isArray(saved)) return [];
    const allowed = rememberable(agent);
    // One per group, as toggleOption keeps it.
    return saved.filter((id): id is string => typeof id === 'string' && allowed.has(id)).reduce<string[]>((kept, id) => toggleOption(agent, kept, id), []);
  } catch {
    return [];
  }
}

export function rememberOptions(agent: TerminalAgent, chosen: string[]) {
  let saved: Record<string, string[]> = {};
  try {
    const parsed = JSON.parse(readSetting(AGENT_OPTIONS_KEY) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed;
  } catch { /* Start over. */ }
  const allowed = rememberable(agent);
  saved[agent.id] = chosen.filter(id => allowed.has(id));
  writeSetting(AGENT_OPTIONS_KEY, JSON.stringify(saved));
}

export function readSetting(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeSetting(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable; the choice is then simply not remembered.
  }
}
