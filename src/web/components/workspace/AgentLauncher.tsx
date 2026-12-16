import { useEffect, useMemo, useState } from 'react';
import { Bot, Check, Copy, Download, GitBranchPlus, Loader2, Play, RefreshCcw, Sparkles, Terminal as TerminalIcon, Wrench, X } from 'lucide-react';
import type { TerminalAgent } from '../../core-api';
import { defaultAgent, orderAgents, rememberedOptions, rememberOptions } from '../../agent-workspace';
import { AgentOptionsPicker } from './AgentOptions.tsx';

export type LaunchChoice = { agent?: string; script?: 'setup' | 'run'; task?: string; options?: string[]; install?: string };

interface AgentLauncherProps {
  /** Null while the agent list loads. */
  agents: TerminalAgent[] | null;
  lastAgent: string | null;
  /** Where the terminal opens: shown so it is clear which checkout this is. */
  folder: string;
  isWorktree: boolean;
  task?: string;
  withTask: boolean;
  onWithTaskChange: (value: boolean) => void;
  scripts: { setup: string; run: string } | null;
  /** What is starting right now, if anything. */
  starting: string;
  /** Agents with an install terminal open in this tab. */
  installing: string[];
  onStart: (choice: LaunchChoice) => void;
  onRefresh: () => void;
  /** Open the new-agent form (a parallel agent in its own worktree). */
  onNewAgent?: () => void;
  /** Show Alisa's own chat. */
  onOpenAlisa?: () => void;
  /** Shown over running terminals: go back to them. */
  onClose?: () => void;
}

/**
 * Pick an agent and how it starts: Claude Code, Codex… (with a permission
 * mode such as bypass), Alisa's own chat, or a plain terminal. Agents that are
 * not installed are listed too, with their vendor's install command.
 */
export function AgentLauncher(props: AgentLauncherProps) {
  const { agents, lastAgent, folder, isWorktree, task, withTask, onWithTaskChange, scripts, starting, installing, onStart, onRefresh, onNewAgent, onOpenAlisa, onClose } = props;
  const ordered = useMemo(() => agents ? orderAgents(agents, lastAgent) : [], [agents, lastAgent]);
  const installed = ordered.filter(agent => agent.installed);
  const missing = ordered.filter(agent => !agent.installed);
  const [selected, setSelected] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [confirmInstall, setConfirmInstall] = useState('');
  const [copied, setCopied] = useState('');
  const hasTask = Boolean(task?.trim());
  const folderName = folder.split(/[\\/]/).filter(Boolean).pop() || folder;
  const busy = Boolean(starting);

  // The last used agent is picked to start with, with the options it had.
  useEffect(() => {
    if (!agents || (selected && installed.some(agent => agent.id === selected))) return;
    const first = defaultAgent(agents, lastAgent);
    setSelected(first);
    setChosen(rememberedOptions(agents.find(agent => agent.id === first)));
  }, [agents, lastAgent, selected, installed]);

  const current = installed.find(agent => agent.id === selected);
  const giveTask = Boolean(current && hasTask && withTask && current.takesTask);
  const pick = (agent: TerminalAgent) => {
    if (agent.id === selected) return;
    setSelected(agent.id);
    setChosen(rememberedOptions(agent));
  };
  const start = (agent: TerminalAgent | undefined, options: string[]) => {
    if (!agent) return;
    rememberOptions(agent, options);
    onStart({ agent: agent.id, options, task: hasTask && withTask && agent.takesTask ? task : undefined });
  };
  const copy = (text: string, key: string) => {
    void navigator.clipboard?.writeText(text).then(() => { setCopied(key); setTimeout(() => setCopied(''), 1500); }).catch(() => undefined);
  };
  const confirming = missing.find(agent => agent.id === confirmInstall);

  return (
    <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-6 py-8" data-agent-launcher>
      <div className="w-full max-w-3xl">
        <div className="flex items-start gap-3" data-studio-art="station">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-slate-100">Start an agent</h2>
            <p className="mt-1 text-[11px] text-slate-500">
              It opens in a terminal in <span className="font-medium text-slate-300">{folderName}</span>
              {isWorktree ? ' (this worktree)' : ' (the main checkout)'}
              <span className="ml-1 font-mono text-[10px] text-slate-600" title={folder}>{folder}</span>
            </p>
          </div>
          {onClose && (
            <button type="button" onClick={onClose} className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-400 hover:bg-white/[0.06] hover:text-slate-200" aria-label="Back to the terminals">
              <X className="h-3.5 w-3.5" /> Back to terminals
            </button>
          )}
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          {agents === null && (
            <div className="col-span-full flex items-center gap-2 py-6 text-[11px] text-slate-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Looking for agents…</div>
          )}
          {installed.map(agent => {
            const isSelected = agent.id === selected;
            return (
              <button
                key={agent.id}
                type="button"
                disabled={busy}
                onClick={() => pick(agent)}
                onDoubleClick={() => start(agent, isSelected ? chosen : rememberedOptions(agent))}
                data-launch-agent={agent.id}
                aria-pressed={isSelected}
                title={`${agent.label} (${agent.command}) · double-click to start`}
                className={'group flex flex-col items-start gap-1 rounded-xl border px-3 py-2.5 text-left transition disabled:opacity-50 ' + (isSelected ? 'border-pink-300/50 bg-pink-300/[0.10]' : 'border-white/10 bg-white/[0.03] hover:border-white/20 hover:bg-white/[0.07]')}
              >
                <span className="flex w-full items-center gap-2">
                  {starting === agent.id ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-pink-200" /> : <Bot className="h-4 w-4 shrink-0 text-pink-300" />}
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold text-slate-100">{agent.label}</span>
                  {agent.id === lastAgent && <span className="shrink-0 rounded bg-pink-300/15 px-1 text-[9px] text-pink-200">last used</span>}
                </span>
                <span className="flex w-full items-center gap-1.5 text-[10px] text-slate-500">
                  <span className="truncate">{agent.vendor}</span>
                  <span className="ml-auto font-mono text-slate-600">{agent.command}</span>
                </span>
              </button>
            );
          })}
          {agents !== null && onOpenAlisa && (
            <button
              type="button"
              onClick={onOpenAlisa}
              data-launch-agent="alisa"
              className="flex flex-col items-start gap-1 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-left transition hover:border-pink-300/30 hover:bg-white/[0.07]"
              title="Alisa's own agent: chats, files and models, in the Alisa tab"
            >
              <span className="flex items-center gap-2"><Sparkles className="h-4 w-4 text-pink-300" /><span className="text-xs font-semibold text-slate-100">Alisa</span></span>
              <span className="text-[10px] text-slate-500">Built in · chat with your models</span>
            </button>
          )}
          {agents !== null && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onStart({})}
              data-launch-agent="shell"
              className="flex flex-col items-start gap-1 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-left transition hover:border-white/20 hover:bg-white/[0.07] disabled:opacity-50"
              title="A plain terminal in this checkout"
            >
              <span className="flex items-center gap-2">
                {starting === 'shell' ? <Loader2 className="h-4 w-4 animate-spin text-slate-300" /> : <TerminalIcon className="h-4 w-4 text-slate-300" />}
                <span className="text-xs font-semibold text-slate-100">Terminal</span>
              </span>
              <span className="text-[10px] text-slate-500">Just a shell</span>
            </button>
          )}
        </div>

        {current && (
          <div className="mt-3 space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.025] p-3" data-launch-panel={current.id}>
            <AgentOptionsPicker agent={current} chosen={chosen} onChange={setChosen} disabled={busy} />
            {hasTask && (
              <label className="flex cursor-pointer items-start gap-2 text-[11px] text-slate-300">
                <input type="checkbox" checked={withTask} onChange={event => onWithTaskChange(event.target.checked)} className="mt-0.5 accent-pink-300" aria-label="Give the agent this worktree's task" />
                <span className="min-w-0">
                  Give it this worktree's task{!current.takesTask && <span className="text-slate-500"> ({current.label} starts without it: paste it in)</span>}
                  <span className="mt-0.5 block whitespace-pre-wrap break-words text-slate-500">{task}</span>
                </span>
              </label>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => start(current, chosen)}
                data-start-agent={current.id}
                className="flex items-center gap-1.5 rounded-lg bg-pink-300/85 px-3 py-1.5 text-[11px] font-semibold text-[#1b1420] hover:bg-pink-200 disabled:opacity-50"
              >
                {starting === current.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Start {current.label}
              </button>
              <span className="min-w-0 truncate font-mono text-[10px] text-slate-600" title="What is typed into the terminal">
                {[current.command, ...(current.options ?? []).filter(option => chosen.includes(option.id)).flatMap(option => option.args), ...(giveTask ? ['"…task…"'] : [])].join(' ')}
              </span>
            </div>
          </div>
        )}

        {agents !== null && installed.length === 0 && (
          <p className="mt-3 text-[11px] leading-relaxed text-amber-200/90">
            No coding agent is installed yet. Install one below (Claude Code, Codex, Gemini CLI…), or chat with Alisa.
          </p>
        )}

        {(scripts?.setup || scripts?.run) && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
            {scripts.setup && (
              <button type="button" disabled={busy} onClick={() => onStart({ script: 'setup' })} title={scripts.setup} className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1 text-slate-300 hover:bg-white/[0.06] disabled:opacity-50">
                <Wrench className="h-3 w-3 text-sky-300" /> Setup script
              </button>
            )}
            {scripts.run && (
              <button type="button" disabled={busy} onClick={() => onStart({ script: 'run' })} title={scripts.run} className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1 text-slate-300 hover:bg-white/[0.06] disabled:opacity-50">
                <Play className="h-3 w-3 text-sky-300" /> Run script
              </button>
            )}
          </div>
        )}

        {missing.length > 0 && (
          <div className="mt-5">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">More agents</h3>
            {confirming && (
              <div className="mt-2 rounded-xl border border-sky-300/25 bg-sky-300/[0.06] p-3 text-[11px] text-slate-200" role="dialog" aria-label={`Install ${confirming.label}`}>
                <p>
                  Install <span className="font-semibold">{confirming.label}</span> ({confirming.vendor})? This runs its vendor's command in a new terminal here, and downloads from the internet:
                </p>
                <code className="mt-1.5 block break-all rounded-md bg-black/40 px-2 py-1.5 font-mono text-[10px] text-sky-100" data-install-command>{confirming.install}</code>
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => { setConfirmInstall(''); onStart({ install: confirming.id }); }}
                    data-confirm-install={confirming.id}
                    className="flex items-center gap-1.5 rounded-lg bg-sky-300/85 px-3 py-1 text-[11px] font-semibold text-[#0d1620] hover:bg-sky-200 disabled:opacity-50"
                  >
                    <Download className="h-3 w-3" /> Install
                  </button>
                  <button type="button" onClick={() => setConfirmInstall('')} className="rounded-lg px-2.5 py-1 text-[11px] text-slate-400 hover:bg-white/[0.06] hover:text-slate-200">Cancel</button>
                  <span className="ml-auto text-[10px] text-slate-500">Most agents ask you to sign in the first time they start.</span>
                </div>
              </div>
            )}
            <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
              {missing.map(agent => {
                const isInstalling = installing.includes(agent.id) || starting === `install ${agent.id}`;
                return (
                  <div key={agent.id} data-missing-agent={agent.id} className="flex items-center gap-2 rounded-lg border border-white/[0.07] bg-white/[0.02] px-2.5 py-1.5">
                    <Bot className="h-3.5 w-3.5 shrink-0 text-slate-600" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[11px] text-slate-300">{agent.label}</span>
                      <span className="block truncate text-[9px] text-slate-600">{agent.vendor} · {agent.command}</span>
                    </span>
                    {isInstalling ? (
                      <span className="flex shrink-0 items-center gap-1 text-[10px] text-sky-200"><Loader2 className="h-3 w-3 animate-spin" /> Installing</span>
                    ) : agent.install && agent.installMissing ? (
                      <span className="shrink-0 text-[9px] text-amber-200/80" title={`${agent.install} needs ${agent.installMissing}, which is not installed`}>Needs {agent.installMissing === 'npm' ? 'Node.js' : agent.installMissing}</span>
                    ) : agent.install ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmInstall(agent.id)}
                        data-install-agent={agent.id}
                        title={agent.install}
                        className="flex shrink-0 items-center gap-1 rounded-md border border-sky-300/25 px-1.5 py-0.5 text-[10px] text-sky-200 hover:bg-sky-300/10 disabled:opacity-50"
                      >
                        <Download className="h-3 w-3" /> Install
                      </button>
                    ) : (
                      <button type="button" onClick={() => agent.docs && copy(agent.docs, agent.id)} title={`No install command for this system. Copy the install guide: ${agent.docs}`} className="flex shrink-0 items-center gap-1 rounded-md border border-white/10 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-white/[0.06]">
                        {copied === agent.id ? <Check className="h-3 w-3 text-emerald-300" /> : <Copy className="h-3 w-3" />} Guide link
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-white/[0.06] pt-3 text-[10px] text-slate-500">
          <button type="button" onClick={onRefresh} className="flex items-center gap-1 text-slate-500 hover:text-slate-300">
            <RefreshCcw className="h-3 w-3" /> Look again
          </button>
          <span>Double-click an agent to start it as it is.</span>
          {onNewAgent && (
            <button type="button" onClick={onNewAgent} className="ml-auto flex items-center gap-1 text-sky-300/90 hover:text-sky-200" title="Start an agent on its own branch, next to the others">
              <GitBranchPlus className="h-3 w-3" /> Or run it in its own worktree
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
