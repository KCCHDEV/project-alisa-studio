import { useEffect, useRef, useState } from 'react';
import { Bot, GitBranchPlus, Loader2, Terminal as TerminalIcon, X } from 'lucide-react';
import type { TerminalAgent } from '../../core-api';
import { defaultAgent, orderAgents, rememberedOptions, rememberOptions, titleFromTask } from '../../agent-workspace';
import { AgentOptionsPicker } from './AgentOptions.tsx';

interface NewAgentDialogProps {
  /** Null while the agent list loads. */
  agents: TerminalAgent[] | null;
  lastAgent: string | null;
  creating: boolean;
  /** Why a worktree can't be made here (not a Git repository…), if so. */
  unavailable?: string;
  /** Why the last attempt failed, if it did. */
  failure?: string;
  /** `extra`: more agents for the same task, each in its own worktree (to compare). */
  onCreate: (task: string, agent: string, options: string[], extra: Array<{ agent: string; options: string[] }>) => void;
  onClose: () => void;
}

/**
 * New agent: a task and which CLI runs it. Creating it makes a worktree on its
 * own branch and starts that agent there, in a terminal, with the task.
 */
export function NewAgentDialog(props: NewAgentDialogProps) {
  const { agents, lastAgent, creating, unavailable, failure, onCreate, onClose } = props;
  const [task, setTask] = useState('');
  const [agent, setAgent] = useState('');
  const [options, setOptions] = useState<string[]>([]);
  const [touched, setTouched] = useState(false);
  /** More agents for the same task, one worktree each. */
  const [extra, setExtra] = useState<string[]>([]);
  const textRef = useRef<HTMLTextAreaElement | null>(null);

  // Preselect the last used agent once the list is known, unless one was picked.
  useEffect(() => {
    if (agents && !touched) {
      const first = defaultAgent(agents, lastAgent);
      setAgent(first);
      setOptions(rememberedOptions(agents.find(item => item.id === first)));
    }
  }, [agents, lastAgent, touched]);
  const choose = (id: string) => {
    setTouched(true);
    setAgent(id);
    setOptions(rememberedOptions(agents?.find(item => item.id === id)));
    setExtra(current => current.filter(item => item !== id));
  };
  const toggleExtra = (id: string) => setExtra(current => (current.includes(id) ? current.filter(item => item !== id) : [...current, id]));

  useEffect(() => { textRef.current?.focus(); }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !creating) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [creating, onClose]);

  const ordered = agents ? orderAgents(agents, lastAgent) : [];
  const installed = ordered.filter(item => item.installed);
  const chosen = installed.find(item => item.id === agent);
  const title = titleFromTask(task);
  const missingCount = ordered.length - installed.length;
  const canCreate = Boolean(title) && !creating && !unavailable;
  const others = installed.filter(item => item.id !== agent);
  const compared = others.filter(item => extra.includes(item.id));
  const submit = () => {
    if (!canCreate) return;
    if (chosen) rememberOptions(chosen, options);
    // The others start with their remembered safe options (never a bypass).
    onCreate(task.trim(), agent, chosen ? options : [], compared.map(item => ({ agent: item.id, options: rememberedOptions(item) })));
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 p-4 pt-[12vh]" onMouseDown={event => { if (event.target === event.currentTarget && !creating) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="New agent" className="w-full max-w-lg overflow-hidden rounded-2xl border border-white/10 bg-[#151a24] shadow-2xl">
        <div className="flex items-center gap-2 border-b border-white/[0.08] px-4 py-3">
          <GitBranchPlus className="h-4 w-4 text-pink-300" />
          <h2 className="flex-1 text-sm font-semibold text-slate-100">New agent</h2>
          <button type="button" onClick={onClose} disabled={creating} className="rounded-lg p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200" aria-label="Close"><X className="h-4 w-4" /></button>
        </div>

        <div className="space-y-3 px-4 py-3">
          <label className="block">
            <span className="text-[11px] font-medium text-slate-300">What should it do?</span>
            <textarea
              ref={textRef}
              value={task}
              onChange={event => setTask(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); } }}
              rows={3}
              placeholder="Fix the login bug"
              aria-label="Task for the new agent"
              className="mt-1 w-full resize-none rounded-lg border border-white/10 bg-black/30 px-2.5 py-2 text-xs text-slate-100 outline-none placeholder:text-slate-600 focus:border-sky-300/40"
            />
          </label>

          <div>
            <span className="text-[11px] font-medium text-slate-300">Run it with</span>
            <div className="mt-1 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Agent to run">
              {agents === null && <span className="flex items-center gap-1.5 text-[11px] text-slate-500"><Loader2 className="h-3 w-3 animate-spin" /> Looking for agents…</span>}
              {installed.map(item => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={agent === item.id}
                  onClick={() => choose(item.id)}
                  className={'flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ' + (agent === item.id ? 'border-pink-300/50 bg-pink-300/15 text-pink-100' : 'border-white/10 text-slate-300 hover:bg-white/[0.06]')}
                >
                  <Bot className="h-3 w-3" /> {item.label}
                </button>
              ))}
              {agents !== null && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={agent === ''}
                  onClick={() => choose('')}
                  className={'flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ' + (agent === '' ? 'border-white/30 bg-white/[0.10] text-white' : 'border-white/10 text-slate-300 hover:bg-white/[0.06]')}
                >
                  <TerminalIcon className="h-3 w-3" /> Terminal only
                </button>
              )}
            </div>
            {chosen && !chosen.takesTask && title && (
              <p className="mt-1 text-[10px] text-slate-500">{chosen.label} starts without the task: paste it in once it is up.</p>
            )}
            {agents !== null && missingCount > 0 && (
              <p className="mt-1 text-[10px] text-slate-600">{missingCount} more agents can be installed from a tab's launcher (New → All agents and options).</p>
            )}
          </div>

          {chosen && (
            <div className="rounded-lg border border-white/[0.07] bg-black/20 p-2.5">
              <AgentOptionsPicker agent={chosen} chosen={options} onChange={setOptions} disabled={creating} />
            </div>
          )}

          {chosen && others.length > 0 && (
            <div>
              <span className="text-[11px] font-medium text-slate-300">Also run it with <span className="font-normal text-slate-500">(each in its own worktree, to compare)</span></span>
              <div className="mt-1 flex flex-wrap gap-1.5" data-fan-out>
                {others.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    role="checkbox"
                    aria-checked={extra.includes(item.id)}
                    onClick={() => toggleExtra(item.id)}
                    disabled={creating}
                    className={'flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ' + (extra.includes(item.id) ? 'border-sky-300/50 bg-sky-300/15 text-sky-100' : 'border-white/10 text-slate-400 hover:bg-white/[0.06]')}
                    data-fan-out-agent={item.id}
                  >
                    <Bot className="h-3 w-3" /> {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <p className="text-[10px] leading-relaxed text-slate-500">
            {title
              ? (compared.length
                ? <>Makes {compared.length + 1} worktrees, “{title} · {chosen?.label}”{compared.map(item => `, “${title} · ${item.label}”`).join('')}, each on its own branch with its agent. Compare them in Changes and merge the best.</>
                : <>Makes a worktree “{title}” on its own branch, then starts {chosen ? chosen.label : 'a terminal'} there.</>)
              : 'Each agent gets its own worktree and branch, so several can work at once.'}
          </p>
          {unavailable && <p className="rounded-lg border border-amber-300/20 bg-amber-300/[0.07] px-2.5 py-1.5 text-[11px] text-amber-100">{unavailable}</p>}
          {failure && <p role="alert" className="rounded-lg border border-rose-300/20 bg-rose-300/10 px-2.5 py-1.5 text-[11px] text-rose-100">{failure}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-white/[0.08] px-4 py-3">
          <span className="mr-auto text-[10px] text-slate-600">Ctrl+Enter</span>
          <button type="button" onClick={onClose} disabled={creating} className="rounded-lg px-3 py-1.5 text-[11px] text-slate-400 hover:bg-white/[0.06] hover:text-slate-200">Cancel</button>
          <button type="button" onClick={submit} disabled={!canCreate} className="flex items-center gap-1.5 rounded-lg bg-pink-300/85 px-3 py-1.5 text-[11px] font-semibold text-[#1b1420] hover:bg-pink-200 disabled:opacity-40">
            {creating && <Loader2 className="h-3 w-3 animate-spin" />} {compared.length ? `Create ${compared.length + 1} and start` : 'Create and start'}
          </button>
        </div>
      </div>
    </div>
  );
}
