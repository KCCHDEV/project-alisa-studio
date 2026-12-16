import { ArrowUpRight, Cpu, Plus, Square, X } from 'lucide-react';

export interface AgentRow {
  id: string;
  name: string;
  location: string;
  status: string;
  detail?: string;
  onOpen: () => void;
  onInterrupt?: () => void;
  interruptLabel?: string;
}

export function AgentsPanel({ rows, onClose, onCoordinator, onLaunch }: {
  rows: AgentRow[];
  onClose: () => void;
  onCoordinator: () => void;
  onLaunch: () => void;
}) {
  return (
    <aside className="studio-agents tab-scroll absolute inset-y-0 right-0 z-40 w-[min(320px,90%)] overflow-y-auto border-l shadow-2xl" aria-label="Active agents">
      <header className="studio-agents-heading" data-studio-art="observatory">
        <h2 className="studio-section-title">Agents <span className="ml-1 font-mono text-xs text-slate-400">{rows.length}</span></h2>
        <button type="button" className="studio-button" onClick={onClose} aria-label="Close agents panel"><X size={14} /></button>
      </header>
      <div className="studio-agent-list">
        <button type="button" className="studio-button studio-button-primary w-full" onClick={onCoordinator}><Cpu size={14} /> Super Agent</button>
        <button type="button" className="studio-button w-full" onClick={() => { onClose(); onLaunch(); }}><Plus size={14} /> New terminal or agent</button>
        {!rows.length && <p className="py-3 text-xs text-slate-400">No active agents in this project.</p>}
        {rows.map(row => (
          <article key={row.id} className="studio-agent-row" data-agent-state={row.status}>
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <h3 className="truncate text-xs font-semibold text-slate-100" title={row.name}>{row.name}</h3>
                <p className="truncate text-[11px] text-slate-400" title={row.location}>{row.location}</p>
              </div>
              <span className="studio-agent-status" data-status={row.status}>{row.status}</span>
            </div>
            {row.detail && <p className="mt-2 line-clamp-2 break-words text-[11px] text-slate-300" title={row.detail}>{row.detail}</p>}
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className="studio-button" onClick={() => { onClose(); row.onOpen(); }}><ArrowUpRight size={13} /> Open</button>
              {row.onInterrupt && (
                <button type="button" className="studio-button text-rose-200" onClick={row.onInterrupt}><Square size={12} /> {row.interruptLabel ?? 'Stop'}</button>
              )}
            </div>
          </article>
        ))}
      </div>
    </aside>
  );
}
