import type { AgentMode } from '../core/types';

export type Command = {
  id: string;
  detail: string;
  group: string;
  aliases?: string[];
  args?: string;
  prompt?: string;
  mode?: AgentMode;
  template?: string;
  skill?: string;
};

type Row = [string, string, string?];
function group(group: string, rows: Row[]): Command[] {
  return rows.map(([names, detail, args]) => {
    const [id, ...aliases] = names.split('|');
    return { id, detail, args, group, aliases };
  });
}

const shared = [
  ...group('Session', [
    ['help|commands', 'Browse commands and shortcuts', '[filter]'],
    ['stats', 'Count visible messages, replies and characters'],
    ['status', 'Connection, workspace, model and permissions'],
    ['doctor', 'Check backend, connection and command discovery'],
    ['usage|quota', 'Check remaining OmniRoute quota'],
    ['model|models', 'Show or change model', '[model]'],
    ['mode', 'Select agent mode', 'ask | plan | code | auto'],
    ['tasks', 'Show agent activity'],
    ['stop|cancel', 'Stop the active run'],
    ['clear', 'Clear messages from this view only'],
    ['copy', 'Copy the latest reply'],
    ['export', 'Save visible chat as Markdown'],
    ['retry', 'Repeat the last user request'],
  ]),
  ...group('Workspace', [
    ['memory', 'Open project instructions in AGENTS.md'],
    ['files', 'Open the file explorer'],
    ['terminal', 'Open the terminal'],
    ['diff', 'Review workspace changes'],
    ['settings|config', 'Open settings'],
    ['permissions', 'Show approval policy'],
    ['yolo', 'Toggle automatic approvals with confirmation'],
    ['skills', 'List available skills and project commands'],
    ['reload-plugins|reload', 'Refresh commands and skills'],
  ]),
];

const studio = [
  ...group('Session', [
    ['new|reset', 'Start a fresh chat, retaining history'],
    ['resume|sessions', 'Browse chats or open by title or ID', '[title or id]'],
    ['rename', 'Rename this chat', 'title'],
    ['pin', 'Pin this chat'], ['unpin', 'Unpin this chat'],
    ['archive', 'Archive this chat'], ['restore', 'Restore this chat'],
    ['context', 'Inspect context usage'],
    ['goal', 'Open the persistent goal editor', '[title]'],
    ['agents', 'Cycle Alisa agent mode'],
    ['swarm', 'Toggle multi-agent swarm'],
    ['activity', 'Inspect recent actions'],
    ['changes', 'Inspect changed files'],
  ]),
  ...group('Workspace', [
    ['plugins|plugin', 'Manage installed skills and plugins'],
    ['providers', 'Manage providers and routes'],
    ['runtime', 'Configure sandbox and runtime'],
    ['worktrees', 'Configure worktrees'],
    ['claude', 'Configure Claude Code routing'],
    ['character', 'Toggle Yurachi companion'],
    ['sound', 'Toggle sound effects'],
    ['theme', 'Open general preferences (fixed Pixel Art theme)'],
    ['ssh', 'Connect to a remote terminal'],
    ['preview', 'Toggle web preview'],
    ['templates', 'Browse starter templates'],
  ]),
];

const checkout = group('Workspace', [
  ['agents', 'Open active agents'], ['super', 'Open Super Agent'],
  ['launch', 'Start another terminal or agent'],
  ['search', 'Search project files'],
]);

const workflows: [string, string, AgentMode, string][] = [
  ['plan', 'Plan work without editing', 'plan', 'Inspect the project and propose an ordered implementation and verification plan. Do not edit files.'],
  ['ask', 'Ask a read-only question', 'ask', 'Answer using evidence from the project.'],
  ['code', 'Implement and verify a task', 'code', 'Implement the request, preserve existing changes and verify the result.'],
  ['auto', 'Choose a workflow automatically', 'auto', 'Choose the appropriate workflow for this request.'],
  ['review', 'Review changes for regressions', 'ask', 'Review the requested scope or current diff. Rank concrete findings by severity with file locations, evidence and missing tests.'],
  ['diff-summary', 'Summarize changes', 'ask', 'Summarize the current diff, affected behavior and remaining risks.'],
  ['debug', 'Trace and fix a bug', 'code', 'Reproduce the issue, isolate its root cause, apply a focused fix and verify with a regression test.'],
  ['test', 'Run relevant tests', 'code', 'Identify and run relevant existing tests. Report failures and evidence. Do not modify files.'],
  ['fix', 'Fix reported failures', 'code', 'Diagnose the reported failures, fix their cause and rerun the failing checks.'],
  ['simplify', 'Simplify recently changed code', 'code', 'Review recent changes for duplication, maintainability and efficiency. Simplify where justified, preserving behavior. Verify.'],
  ['refactor', 'Refactor while preserving behavior', 'code', 'Refactor the requested scope without changing public behavior. Verify before and after.'],
  ['explain', 'Explain project code', 'ask', 'Explain the relevant code, control flow and design decisions using file references.'],
  ['compact', 'Generate a concise handoff summary', 'ask', 'Summarize this conversation for a fresh session. Include goals, decisions, files, checks, blockers and next actions.'],
  ['init', 'Prepare project instructions', 'code', 'Inspect the project and create or update AGENTS.md with verified commands and conventions. Preserve existing guidance.'],
  ['docs', 'Update documentation', 'code', 'Update documentation for the requested scope using verified examples and existing conventions.'],
  ['commit', 'Draft a commit message', 'ask', 'Inspect staged and unstaged changes. Draft a concise commit message without changing Git state.'],
  ['pr', 'Draft a pull request', 'ask', 'Draft a pull request title, summary and test plan based on the changes. Do not publish.'],
];

export function commandList(isStudio: boolean, extras: Command[] = []) {
  const list: Command[] = [...shared, ...(isStudio ? studio : checkout),
    ...workflows.map(([id, detail, mode, prompt]) => ({ id, detail, mode, prompt, group: 'Workflow', args: '[task]' }))];
  const names = new Set(list.flatMap(c => [c.id, ...c.aliases ?? []]));
  for (const item of extras) {
    const id = names.has(item.id) ? item.group.toLowerCase() + ':' + item.id : item.id;
    if (!names.has(id)) { list.push({ ...item, id }); names.add(id); }
  }
  return list;
}

export function matches(list: Command[], query: string) {
  const q = query.toLowerCase();
  const score = (c: Command) => Math.min(...[c.id, ...c.aliases ?? []].map(name =>
    name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : c.detail.toLowerCase().includes(q) ? 3 : 4));
  return list.filter(c => score(c) < 4).sort((a,b) => score(a) - score(b));
}

export function parseCommand(input: string, list: Command[]) {
  const parts = /^\/([^\s/]*)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!parts) return null;
  const name = parts[1].toLowerCase();
  return { name, command: list.find(c => c.id === name || c.aliases?.includes(name)), args: parts[2]?.trim() ?? '' };
}

export function expandTemplate(body: string, args: string) {
  const tokens = (args.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(t => t.replace(/^(["'])(.*)\1$/, '$2'));
  let replaced = false;
  const result = body.replace(/\$ARGUMENTS(?:\[(\d+)\])?|\$(\d+)\b/g, (_, bracket, index) => {
    replaced = true;
    return bracket != null || index != null ? tokens[Number(bracket ?? index)] ?? '' : args;
  });
  return !replaced && args ? result + '\n\n' + args : result;
}

/** Only instruction templates and skills can be combined, never UI or permission actions. */
export function skillRequest(first: Command, args: string, list: Command[]) {
  const selected = [first];
  while (args.startsWith('/')) {
    const next = parseCommand(args, list);
    if (!next?.command || !(next.command.template || next.command.skill)) break;
    if (selected.length >= 6) throw Error('Use at most six skills in a single request.');
    selected.push(next.command);
    args = next.args;
  }
  const skills = selected.flatMap(c => c.skill ? [c.skill] : []);
  const preview = selected.some(c => !!c.template);
  const parts = selected.map(c => c.template ? expandTemplate(c.template, args) : c.prompt);
  if (args && !preview) parts.push(args);
  return { prompt: parts.join('\n\n'), skills, preview };
}
