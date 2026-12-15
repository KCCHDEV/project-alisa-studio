import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, GitBranch, Loader2, Trash2, X } from 'lucide-react';
import type { WorktreeRecord } from '../../orchestrator-types';
import { closeWorktreeWarnings } from '../../agent-workspace';

interface CloseWorktreeDialogProps {
  record: WorktreeRecord;
  /** Labels of the coding agents running in its terminals. */
  terminalAgents: string[];
  alisaRunning: boolean;
  busy: boolean;
  error: string;
  onConfirm: (deleteBranch: boolean) => void;
  onReview: () => void;
  onCancel: () => void;
}

/**
 * Closing a worktree tab removes its checkout (forced, like `git worktree
 * remove --force`), so this says first what would be lost. The branch is kept
 * unless the user asks to delete it.
 */
export function CloseWorktreeDialog(props: CloseWorktreeDialogProps) {
  const { record, terminalAgents, alisaRunning, busy, error, onConfirm, onReview, onCancel } = props;
  const [deleteBranch, setDeleteBranch] = useState(false);
  const { warnings, blocked } = closeWorktreeWarnings(record, { terminalAgents, alisaRunning, deleteBranch });
  const risky = warnings.length > 0;
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  // Opened from a terminal (Ctrl+Shift+W), focus would stay there: it moves to
  // Cancel, so Enter never removes by accident, and Esc closes the dialog.
  useEffect(() => { cancelRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={`Close ${record.title}`} data-close-worktree={record.id}>
      <div className="w-full max-w-md rounded-xl border border-white/10 bg-[#141922] shadow-2xl">
        <div className="flex items-center gap-2 border-b border-white/[0.08] px-4 py-3">
          <Trash2 className="h-4 w-4 text-rose-300" />
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">Close “{record.title}”</h2>
          <button type="button" onClick={onCancel} className="rounded p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200" aria-label="Cancel"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-3 px-4 py-3 text-[12px] text-slate-300">
          <p>
            This removes the worktree folder <span className="break-all font-mono text-[11px] text-slate-400">{record.path}</span>.
          </p>
          {warnings.length > 0 ? (
            <ul className="space-y-1.5" data-close-warnings>
              {warnings.map(warning => (
                <li key={warning} className="flex gap-2 rounded-lg border border-amber-300/20 bg-amber-300/[0.07] px-2.5 py-1.5 text-[11px] text-amber-100">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> <span>{warning}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[11px] text-emerald-200">Nothing uncommitted or unmerged: safe to close.</p>
          )}
          <label className="flex items-center gap-2 text-[11px] text-slate-400">
            <input type="checkbox" checked={deleteBranch} onChange={event => setDeleteBranch(event.target.checked)} data-delete-branch />
            <GitBranch className="h-3 w-3" /> Also delete the branch <span className="font-mono text-slate-300">{record.branch}</span>
          </label>
          {blocked && <p className="rounded-lg bg-rose-300/10 px-2.5 py-1.5 text-[11px] text-rose-200">{blocked}</p>}
          {error && <p className="rounded-lg bg-rose-300/10 px-2.5 py-1.5 text-[11px] text-rose-200">{error}</p>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-white/[0.08] px-4 py-3">
          {(record.status.dirtyCount > 0 || record.status.ahead > 0) && (
            <button type="button" onClick={onReview} className="mr-auto rounded-lg px-3 py-1.5 text-[11px] text-sky-200 hover:bg-sky-300/10">Review changes first</button>
          )}
          <button ref={cancelRef} type="button" onClick={onCancel} className="rounded-lg px-3 py-1.5 text-[11px] text-slate-300 hover:bg-white/[0.06]" data-cancel-close>Cancel</button>
          <button
            type="button"
            onClick={() => onConfirm(deleteBranch)}
            disabled={busy || Boolean(blocked)}
            className={'flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold disabled:opacity-40 ' + (risky ? 'bg-rose-400/90 text-white hover:bg-rose-400' : 'bg-white/90 text-slate-900 hover:bg-white')}
            data-confirm-close
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />} {risky ? 'Remove anyway' : 'Remove worktree'}
          </button>
        </div>
      </div>
    </div>
  );
}
