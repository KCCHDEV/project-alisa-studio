import { GitBranch, Home, Loader2, Plus, Sparkles, X } from 'lucide-react';
import type { RunSnapshot, WorktreeRecord } from '../../orchestrator-types';
import type { TerminalStatus } from '../../core-api';

export interface AgentTab {
  id: string;
  /** `alisa`: Alisa's own chat; `main`: the project folder; `worktree`: one agent's checkout. */
  kind: 'alisa' | 'main' | 'worktree';
  title: string;
  record?: WorktreeRecord;
  run?: RunSnapshot;
}

interface AgentTabBarProps {
  tabs: AgentTab[];
  activeTabId: string;
  onSelect: (tabId: string) => void;
  /** Open the new-agent form; absent when worktrees can't be made here. */
  onNew?: () => void;
  /** Why worktrees can't be made here, shown on the disabled button. */
  newUnavailable?: string;
  creating: boolean;
  /** Per tab: what its terminal agents are doing. */
  terminalStatus?: Record<string, { status: TerminalStatus | null; agents: number }>;
  /** Close a worktree tab (the workspace asks before removing it). */
  onClose?: (tabId: string) => void;
}

function tabTone(run?: RunSnapshot, terminal?: { status: TerminalStatus | null; agents: number }): string {
  // Interactive agents in the tab's terminals speak first: they may need the user.
  if (terminal?.agents && terminal.status === 'attention') return 'bg-amber-400 animate-pulse';
  if (terminal?.agents && terminal.status === 'working') return 'bg-sky-400 animate-pulse';
  if (!run && terminal?.agents) return 'bg-emerald-400';
  if (!run) return 'bg-slate-600';
  if (run.status === 'running' || run.status === 'queued') return 'bg-sky-400';
  if (run.status === 'done') return 'bg-emerald-400';
  if (run.status === 'error') return 'bg-rose-400';
  return 'bg-amber-400';
}

/**
 * One tab per agent, so every parallel agent is a
 * first-class tab rather than a card in a grid.
 */
export function AgentTabBar(props: AgentTabBarProps) {
  const { tabs, activeTabId, onSelect, onNew, newUnavailable, creating, terminalStatus, onClose } = props;

  return (
    <div className="tab-scroll flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-white/[0.08] bg-[#0f131b] px-2">
      {tabs.map((tab, index) => {
        const isActive = tab.id === activeTabId;
        const shortcut = index < 9 ? ` (Ctrl+${index + 1})` : '';
        return (
          <div
            key={tab.id}
            data-studio-tab-selected={isActive}
            className={'group flex shrink-0 items-center rounded-t-lg border-b-2 text-[11px] transition ' + (isActive
              ? (tab.kind === 'alisa' ? 'border-pink-300/60 bg-white/[0.06] text-white' : 'border-sky-300/60 bg-white/[0.06] text-white')
              : 'border-transparent text-slate-500 hover:bg-white/[0.03] hover:text-slate-300')}
          >
            <button
              type="button"
              onClick={() => onSelect(tab.id)}
              onAuxClick={event => { if (event.button === 1 && tab.kind === 'worktree' && onClose) { event.preventDefault(); onClose(tab.id); } }}
              data-agent-tab={tab.id}
              aria-pressed={isActive}
              title={(tab.kind === 'alisa' ? "Alisa's own agent: chats, files, models" : tab.kind === 'main' ? 'The project folder itself' : tab.record?.branch ?? tab.title) + shortcut}
              className="flex items-center gap-1.5 py-1.5 pl-2.5 pr-1.5"
            >
              {tab.kind === 'alisa' ? <Sparkles className="h-3 w-3 shrink-0 text-pink-300" /> : <>
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${tabTone(tab.run, terminalStatus?.[tab.id])}`}
                  title={terminalStatus?.[tab.id]?.agents ? `${terminalStatus[tab.id].agents} agent(s) · ${terminalStatus[tab.id].status === 'attention' ? 'needs your input' : terminalStatus[tab.id].status ?? 'idle'}` : undefined}
                />
                {tab.kind === 'main' ? <Home className="h-2.5 w-2.5 shrink-0 text-slate-500" /> : <GitBranch className="h-2.5 w-2.5 shrink-0 text-slate-600" />}
              </>}
              <span className="max-w-[190px] truncate">{tab.title}</span>
              {tab.record && tab.record.status.dirtyCount > 0 && (
                <span className="shrink-0 rounded bg-amber-300/15 px-1 text-[9px] text-amber-200">{tab.record.status.dirtyCount}</span>
              )}
            </button>
            {tab.kind === 'worktree' && onClose && (
              <button
                type="button"
                onClick={() => onClose(tab.id)}
                className={'mr-1 rounded p-0.5 text-slate-600 hover:bg-white/[0.08] hover:text-slate-200 ' + (isActive ? '' : 'opacity-0 group-hover:opacity-100 focus:opacity-100')}
                title="Close: remove this worktree (asks first)"
                aria-label={`Close ${tab.title}`}
                data-close-tab={tab.id}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        );
      })}

      <button
        type="button"
        onClick={onNew}
        disabled={!onNew || creating}
        title={newUnavailable ?? 'New agent in its own worktree'}
        aria-label="New agent"
        className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-slate-500 hover:bg-white/[0.06] hover:text-slate-200 disabled:opacity-40"
      >
        {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}
