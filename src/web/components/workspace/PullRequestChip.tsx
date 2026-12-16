import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleDashed, ExternalLink, GitPullRequest, Loader2, RefreshCcw, Send, X, XCircle } from 'lucide-react';
import { API_BASE } from '../WorktreeTile.tsx';
import type { WorktreeRecord } from '../../orchestrator-types';

interface PullRequestCheck { name: string; state: 'passed' | 'failed' | 'pending' | 'skipped'; url?: string }
interface PullRequestInfo {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  reviewDecision: string | null;
  checks: PullRequestCheck[];
  summary: { total: number; passed: number; failed: number; pending: number };
}
type PrStatus = { available: false; reason: string } | { available: true; pr: PullRequestInfo | null; fixPrompt?: string };

/** While a tab is shown, its PR is read again this often (gh is rate-limited). */
const PR_POLL_MS = 60_000;

async function request<T>(route: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${route}`, { ...init, headers: { 'Content-Type': 'application/json', Origin: window.location.origin, ...(init?.headers ?? {}) } });
  const payload = await response.json() as any;
  if (!response.ok) throw new Error(payload?.error || 'Request failed');
  return payload as T;
}

export function openExternal(url: string, onNotice: (message: string) => void) {
  void request('/api/open-url', { method: 'POST', body: JSON.stringify({ url }) }).catch(err => onNotice(err instanceof Error ? err.message : 'Unable to open the link'));
}

function chipTone(pr: PullRequestInfo): string {
  if (pr.state === 'MERGED') return 'border-violet-300/30 bg-violet-300/10 text-violet-100';
  if (pr.state === 'CLOSED') return 'border-white/10 text-slate-500';
  if (pr.summary.failed) return 'border-rose-300/30 bg-rose-300/10 text-rose-100';
  if (pr.summary.pending) return 'border-sky-300/30 bg-sky-300/10 text-sky-100';
  return 'border-emerald-300/30 bg-emerald-300/10 text-emerald-100';
}

function CheckIcon({ state }: { state: PullRequestCheck['state'] }) {
  if (state === 'passed') return <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-300" />;
  if (state === 'failed') return <XCircle className="h-3 w-3 shrink-0 text-rose-300" />;
  if (state === 'pending') return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-sky-300" />;
  return <CircleDashed className="h-3 w-3 shrink-0 text-slate-500" />;
}

interface PullRequestChipProps {
  record: WorktreeRecord;
  /** Coding agents running in this worktree's terminals. */
  agents: Array<{ id: string; label: string }>;
  onSendToAgent: (sessionId: string, prompt: string) => void;
  onNotice: (message: string) => void;
}

/**
 * The worktree branch's pull request in the tab header: its checks at a glance,
 * the list on click, failing checks sent to the agent, or Create PR.
 */
export function PullRequestChip(props: PullRequestChipProps) {
  const { record, agents, onSendToAgent, onNotice } = props;
  const [status, setStatus] = useState<PrStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async (fresh = false) => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const next = await request<PrStatus>(`/api/worktrees/pr?id=${encodeURIComponent(record.id)}${fresh ? '&fresh=1' : ''}`);
      if (mine === seq.current) setStatus(next);
    } catch (err) {
      if (mine === seq.current) setStatus({ available: false, reason: err instanceof Error ? err.message : 'Unable to read the pull request' });
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [record.id]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, PR_POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  if (!status) return null;
  if (!status.available) {
    return (
      <button type="button" onClick={() => onNotice(status.reason)} className="flex shrink-0 items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-[11px] text-slate-500 hover:bg-white/[0.06]" title={status.reason} data-pr-unavailable>
        <GitPullRequest className="h-3 w-3" /> PR
      </button>
    );
  }

  const pr = status.pr;
  if (!pr || pr.state === 'CLOSED') {
    const reason = record.status.dirtyCount ? 'Commit the changes first (Changes)' : !record.status.ahead ? 'No commits to propose yet' : '';
    return <>
      <button
        type="button"
        onClick={() => (reason ? onNotice(reason) : setCreating(true))}
        className={'flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition ' + (reason ? 'border-white/10 text-slate-500 hover:bg-white/[0.06]' : 'border-emerald-300/30 text-emerald-100 hover:bg-emerald-300/10')}
        title={reason || 'Push the branch and open a pull request'}
        data-create-pr
      >
        <GitPullRequest className="h-3 w-3" /> Create PR
      </button>
      {creating && (
        <CreatePullRequestDialog
          record={record}
          onClose={() => setCreating(false)}
          onCreated={url => { setCreating(false); onNotice(`Pull request opened: ${url}`); void load(true); }}
        />
      )}
    </>;
  }

  const stateLabel = pr.state === 'MERGED' ? 'merged' : pr.isDraft ? 'draft' : pr.summary.failed ? `${pr.summary.failed} failing` : pr.summary.pending ? 'checks running' : pr.summary.total ? 'checks passed' : 'open';
  const failingAgent = agents[0];

  return (
    <div className="relative shrink-0">
      <button type="button" onClick={() => setOpen(value => !value)} className={'flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition hover:brightness-125 ' + chipTone(pr)} aria-expanded={open} data-pr-chip={pr.number}>
        <GitPullRequest className="h-3 w-3" /> #{pr.number}
        <span className="opacity-80">{stateLabel}</span>
        {loading && <Loader2 className="h-3 w-3 animate-spin opacity-60" />}
      </button>
      {open && <>
        <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
        <div className="absolute right-0 top-8 z-40 w-80 rounded-xl border border-white/10 bg-[#161b25] p-3 text-[11px] shadow-2xl" data-pr-panel>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate font-semibold text-slate-100" title={pr.title}>#{pr.number} {pr.title}</p>
              <p className="mt-0.5 text-[10px] text-slate-500">
                {pr.state.toLowerCase()}{pr.isDraft ? ' · draft' : ''}{pr.reviewDecision ? ` · ${pr.reviewDecision.toLowerCase().replace(/_/g, ' ')}` : ''}
              </p>
            </div>
            <button type="button" onClick={() => void load(true)} className="rounded p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200" title="Check again"><RefreshCcw className={'h-3 w-3 ' + (loading ? 'animate-spin' : '')} /></button>
          </div>
          <div className="mt-2 max-h-56 space-y-0.5 overflow-y-auto">
            {!pr.checks.length && <p className="text-[10px] text-slate-500">No checks reported.</p>}
            {pr.checks.map(check => (
              <button key={check.name} type="button" disabled={!check.url} onClick={() => check.url && openExternal(check.url, onNotice)} className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-slate-300 hover:bg-white/[0.05] disabled:cursor-default" data-pr-check={check.state}>
                <CheckIcon state={check.state} />
                <span className="min-w-0 flex-1 truncate">{check.name}</span>
                {check.url && <ExternalLink className="h-2.5 w-2.5 shrink-0 text-slate-600" />}
              </button>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            <button type="button" onClick={() => openExternal(pr.url, onNotice)} className="flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-slate-200 hover:bg-white/[0.06]"><ExternalLink className="h-3 w-3" /> Open on GitHub</button>
            {status.fixPrompt && (
              failingAgent
                ? <button type="button" onClick={() => { onSendToAgent(failingAgent.id, status.fixPrompt!); setOpen(false); }} className="flex items-center gap-1 rounded-lg border border-rose-300/30 bg-rose-300/10 px-2 py-1 text-rose-100 hover:bg-rose-300/15" data-send-failing-checks>
                    <Send className="h-3 w-3" /> Ask {failingAgent.label} to fix
                  </button>
                : <button type="button" onClick={() => { void navigator.clipboard.writeText(status.fixPrompt!).then(() => onNotice('Copied the failing checks: paste them to an agent'), () => onNotice(status.fixPrompt!)); }} className="flex items-center gap-1 rounded-lg border border-rose-300/30 px-2 py-1 text-rose-100 hover:bg-rose-300/10">
                    Copy failing checks
                  </button>
            )}
          </div>
        </div>
      </>}
    </div>
  );
}

function CreatePullRequestDialog(props: { record: WorktreeRecord; onClose: () => void; onCreated: (url: string) => void }) {
  const { record, onClose, onCreated } = props;
  const [title, setTitle] = useState(record.title);
  const [body, setBody] = useState('');
  const [base, setBase] = useState<string | null>(null);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    void request<{ title: string; body: string; base: string | null }>(`/api/worktrees/pr-draft?id=${encodeURIComponent(record.id)}`)
      .then(proposal => { setTitle(proposal.title); setBody(proposal.body); setBase(proposal.base); })
      .catch(() => undefined);
  }, [record.id]);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const created = await request<{ url: string }>('/api/worktrees/pr', { method: 'POST', body: JSON.stringify({ id: record.id, title, body, draft }) });
      onCreated(created.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create the pull request');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label="Create pull request" data-create-pr-dialog>
      <div className="w-full max-w-lg rounded-xl border border-white/10 bg-[#141922] shadow-2xl">
        <div className="flex items-center gap-2 border-b border-white/[0.08] px-4 py-3">
          <GitPullRequest className="h-4 w-4 text-emerald-300" />
          <h2 className="min-w-0 flex-1 text-sm font-semibold text-slate-100">Create pull request</h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200" aria-label="Cancel"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-3 px-4 py-3 text-[12px]">
          <p className="text-[11px] text-slate-400">
            Pushes <span className="font-mono text-slate-200">{record.branch}</span> to <span className="font-mono text-slate-200">origin</span> and opens a pull request{base ? <> into <span className="font-mono text-slate-200">{base}</span></> : ''} with your GitHub CLI login.
          </p>
          <label className="block">
            <span className="text-[10px] uppercase tracking-wide text-slate-500">Title</span>
            <input value={title} onChange={event => setTitle(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-slate-100 outline-none focus:border-white/25" data-pr-title />
          </label>
          <label className="block">
            <span className="text-[10px] uppercase tracking-wide text-slate-500">Description</span>
            <textarea value={body} onChange={event => setBody(event.target.value)} rows={8} className="mt-1 w-full resize-y rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-slate-200 outline-none focus:border-white/25" data-pr-body />
          </label>
          <label className="flex items-center gap-2 text-[11px] text-slate-400">
            <input type="checkbox" checked={draft} onChange={event => setDraft(event.target.checked)} /> Open as a draft
          </label>
          {error && <p className="rounded-lg bg-rose-300/10 px-2.5 py-1.5 text-[11px] text-rose-200" role="alert">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-white/[0.08] px-4 py-3">
          <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-[11px] text-slate-300 hover:bg-white/[0.06]">Cancel</button>
          <button type="button" onClick={() => void create()} disabled={busy || !title.trim()} className="flex items-center gap-1.5 rounded-lg bg-emerald-300/90 px-3 py-1.5 text-[11px] font-semibold text-slate-900 hover:bg-emerald-300 disabled:opacity-40" data-confirm-create-pr>
            {busy && <Loader2 className="h-3 w-3 animate-spin" />} Push and create
          </button>
        </div>
      </div>
    </div>
  );
}
