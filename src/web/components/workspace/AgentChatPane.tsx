import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, GitMerge, Loader2, Send, Square, Trash2 } from 'lucide-react';
import { API_BASE, WS_URL } from '../WorktreeTile.tsx';
import type { RunSnapshot, WorktreeRecord } from '../../orchestrator-types';
import { terminalStore } from '../../terminal-store';
import { useCommands } from '../SlashMenu';
import type { AgentMode } from '../../../core/types';
import { AgentApproval, type PendingAgentApproval } from './AgentApproval';

interface AgentChatPaneProps {
  model: string;
  onCommand: (id: string) => void;
  worktreeId?: string;
  workspace: string;
  title: string;
  record?: WorktreeRecord;
  run?: RunSnapshot;
  /** Mirrors the studio YOLO setting, so the approval policy is never a surprise. */
  yoloMode: boolean;
  yoloSaving: boolean;
  onToggleYolo: () => void;
  onNotice: (message: string) => void;
  onChanged: () => void;
}

export interface SuperAgentWorker {
  id: string;
  worktreeId: string;
  title: string;
  engine: 'alisa' | 'cli';
  cliAgentId?: string;
  branch: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  detail: string;
  changedFiles: number;
  additions: number;
  deletions: number;
  durationMs?: number;
}

interface ChatLine {
  id?: string;
  role: 'user' | 'agent' | 'system';
  text: string;
}

async function postJson<T>(route: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${API_BASE}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
    body: JSON.stringify(body),
  });
  const payload = await response.json() as any;
  if (!response.ok) throw new Error(payload?.error || 'Request failed');
  return payload as T;
}

const drafts = new Map<string, string>();

/**
 * Chat view for one agent tab. Each tab owns its own socket so several agents can
 * stream independently, and events are filtered by the run that owns the tab.
 */
export function AgentChatPane(props: AgentChatPaneProps) {
  const { worktreeId, workspace, title, record, run, yoloMode, yoloSaving, onToggleYolo, onNotice, onChanged } = props;
  const [lines, setLines] = useState<ChatLine[]>([]);
  const draftKey = JSON.stringify([workspace, worktreeId]);
  const [input, setInput] = useState(() => drafts.get(draftKey) ?? '');
  const followOutput = useRef(true);
  const [mode, setMode] = useState<AgentMode>();
  const [model, setModel] = useState('');
  const [detail, setDetail] = useState('');
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [engine, setEngine] = useState<'alisa' | 'cli'>(record?.engine === 'cli' ? 'cli' : 'alisa');
  const runIdRef = useRef<string>('');
  const [stopping, setStopping] = useState(false);
  const [approval, setApproval] = useState<PendingAgentApproval | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (closed) return;
      const socket = new WebSocket(WS_URL);
      socketRef.current = socket;
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: 'subscribe_workspace_run', channel: worktreeId ?? 'main' }));
        setConnected(true);
      };
      socket.onclose = () => {
        setConnected(false);
        if (!closed) retry = setTimeout(connect, 1200);
      };
      socket.onmessage = event => {
        let payload: any;
        try { payload = JSON.parse(String(event.data)); } catch { return; }
        if (payload.type === 'workspace_transcript' && payload.channel === (worktreeId ?? 'main')) {
          const history = (payload.messages as Array<{ id: string; role: string; content: string }>).map<ChatLine>(message => ({
            id: message.id, role: message.role === 'user' ? 'user' : 'agent', text: message.content,
          })).filter(message => message.text.trim());
          const ids = new Set(history.map(line => line.id));
          setLines(current => [...history, ...current.filter(line => !ids.has(line.id) &&
            (line.id || line.role !== 'user' || !history.some(saved => saved.role === 'user' && saved.text === line.text)))]);
          if (payload.detail && !runIdRef.current) setDetail(payload.detail);
          return;
        }
        const matches = (entry: RunSnapshot) => entry.workspace === workspace && entry.worktreeId === worktreeId && !entry.coordinator;
        if (payload.type === 'orchestrator_snapshot' || payload.type === 'orchestrator_run_started') {
          const active = payload.type === 'orchestrator_snapshot'
            ? (payload.runs as RunSnapshot[]).find(matches)
            : matches(payload.run) ? payload.run : undefined;
          if (active) {
            runIdRef.current = active.id;
            setBusy(true);
            setDetail(active.detail);
          } else if (payload.type === 'orchestrator_snapshot') {
            runIdRef.current = '';
            setBusy(false);
            setStopping(false);
            setApproval(null);
          }
          return;
        }
        if (payload.type === 'orchestrator_run_finished' && matches(payload.run) && payload.run.id === runIdRef.current) {
          runIdRef.current = '';
          setBusy(false);
          setStopping(false);
          setApproval(null);
          setDetail(payload.run.detail);
          onChanged();
          return;
        }
        if (payload.type === 'error' && !payload.runId) {
          setLines(current => [...current, { role: 'system', text: String(payload.message) }]);
          if (!runIdRef.current) setBusy(false);
          return;
        }
        if (!payload.runId || payload.runId !== runIdRef.current) return;
        if (payload.type === 'task_state') {
          setDetail(payload.detail || '');
        } else if (payload.type === 'message_added' && payload.message) {
          if (payload.message.role !== 'assistant' && payload.message.role !== 'user') return;
          const line: ChatLine = { id: payload.message.id, role: payload.message.role === 'user' ? 'user' : 'agent', text: String(payload.message.content ?? '') };
          if (!line.text.trim()) return;
          setLines(current => {
            if (current.some(item => item.id === line.id)) return current;
            const optimistic = current.findIndex(item => !item.id && item.role === 'user' && item.text === line.text);
            const next = [...current];
            if (line.role === 'user' && optimistic >= 0) next[optimistic] = line;
            else next.push(line);
            return next;
          });
        } else if (payload.type === 'cli_agent_output' && payload.data) {
          setLines(current => {
            const last = current.at(-1);
            if (last?.role === 'system') return [...current.slice(0, -1), { role: 'system', text: last.text + payload.data }];
            return [...current, { role: 'system', text: payload.data }];
          });
        } else if (payload.type === 'error' && payload.message) {
          setLines(current => [...current, { role: 'system', text: `⚠ ${payload.message}` }]);
        } else if (payload.type === 'approval_requested') {
          setApproval(payload);
        } else if (payload.type === 'approval_resolved') {
          setApproval(current => current?.resolveId === payload.resolveId ? null : current);
        }
      };
    };
    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      try { socketRef.current?.close(); } catch { /* Already closing. */ }
    };
  }, [onChanged, workspace, worktreeId]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node && followOutput.current) node.scrollTop = node.scrollHeight;
  }, [lines]);

  const send = useCallback((prompt: string, override?: AgentMode, skills?: string[]) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({
      type: 'start_task',
      prompt,
      model: model || undefined,
      skills,
      mode: override ?? mode,
      worktreeId,
      engine,
      cliAgentId: record?.cliAgentId,
      swarm: false,
    }));
    return true;
  }, [engine, record?.cliAgentId, worktreeId, model, mode]);

  const sendTask = (prompt: string, override?: AgentMode, skills?: string[]) => {
    if (!prompt || busy) return;
    if (!send(prompt, override, skills)) {
      setLines(current => [...current, { role: 'system', text: '⚠ Not connected to the backend yet' }]);
      return;
    }
    setLines(current => [...current, { role: 'user', text: prompt }]);
    drafts.delete(draftKey);
    followOutput.current = true;
    setInput('');
    setBusy(true);
  };

  // A tab that was already running before it opened still needs its run id so the
  // event filter can be installed.
  useEffect(() => {
    if (run?.id) {
      runIdRef.current = run.id;
      setBusy(true);
    }
  }, [run?.id]);

  const stop = useCallback(() => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (!runIdRef.current) return;
    socket.send(JSON.stringify({ type: 'abort_task', runId: runIdRef.current }));
    setStopping(true);
  }, []);

  const commands = useCommands({
    input, workspace, worktreeId, busy, connected, yolo: yoloMode, messages: lines,
    status: [title, engine, model || props.model, mode || 'session mode', connected ? (detail || 'connected') : 'offline',
      yoloMode ? 'YOLO' : 'Approvals enabled'].join(' · '),
    change: text => {
      if (text) drafts.set(draftKey, text);
      else drafts.delete(draftKey);
      setInput(text);
    },
    send: sendTask,
    run: (id, args) => {
      switch (id) {
        case 'clear': setLines([]); break;
        case 'stop': if (busy && runIdRef.current) stop(); else onNotice('No active run to stop'); break;
        case 'yolo': onToggleYolo(); break;
        case 'mode': setMode(args as AgentMode); onNotice('Mode: ' + args); break;
        case 'model':
          if (args) setModel(args);
          onNotice('Alisa model: ' + (args || model || props.model));
          break;
        default: props.onCommand(id);
      }
    },
  });
  function submit() {
    if (engine === 'alisa' && commands.submit()) return;
    sendTask(input.trim());
  }

  const merge = useCallback(async () => {
    if (!record) return;
    try {
      const result = await postJson<any>('/api/worktrees/merge', { id: record.id });
      onNotice(result.conflicted ? `${record.branch} conflicts with main; nothing was changed. Review it to update it from main.` : result.alreadyUpToDate ? 'Already up to date' : `Merged ${record.branch}`);
      onChanged();
    } catch (err) {
      onNotice(err instanceof Error ? err.message : 'Unable to merge');
    }
  }, [record, onNotice, onChanged]);

  const remove = useCallback(async () => {
    if (!record) return;
    try {
      // Its terminals hold the folder open (Windows refuses to delete it).
      await terminalStore.closeOwner(`worktree:${record.id}`);
      await postJson('/api/worktrees/remove', { id: record.id, deleteBranch: true });
      onNotice(`Removed ${record.title}`);
      onChanged();
    } catch (err) {
      onNotice(err instanceof Error ? err.message : 'Unable to remove the worktree');
    }
  }, [record, onNotice, onChanged]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#0b0d12]">
      <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.06] px-3 py-1.5">
        <Bot className="h-3 w-3 shrink-0 text-pink-300" />
        <span className="min-w-0 truncate text-[11px] text-slate-300">{title}</span>
        <select
          disabled={busy} value={engine}
          onChange={event => setEngine(event.target.value as 'alisa' | 'cli')}
          className="shrink-0 rounded border border-white/10 bg-black/40 px-1.5 py-0.5 text-[10px] text-slate-300 outline-none"
        >
          <option value="alisa">Alisa agent</option>
          <option value="cli" disabled={!record?.cliAgentId}>External CLI</option>
        </select>
        <button
          type="button"
          onClick={onToggleYolo}
          disabled={yoloSaving}
          title={yoloMode
            ? 'YOLO on: agents run without stopping for approval prompts'
            : 'Safe mode: approval-gated actions wait for confirmation'}
          className={'shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] uppercase tracking-[0.1em] transition disabled:opacity-40 ' + (yoloMode
            ? 'border-rose-300/30 bg-rose-300/10 text-rose-200'
            : 'border-white/10 text-slate-500 hover:border-white/20 hover:text-slate-300')}
        >
          {yoloMode ? 'YOLO' : 'Safe'}
        </button>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[10px] text-slate-600">
          {connected ? <span className="text-emerald-400">live</span> : <span className="text-amber-400">connecting…</span>}
          {busy && <Loader2 className="h-3 w-3 animate-spin text-sky-300" />}
        </span>
        {record && (
          <>
            <button type="button" disabled={busy} onClick={() => void merge()} className="flex shrink-0 items-center gap-1 rounded-md border border-emerald-300/25 bg-emerald-300/10 px-1.5 py-0.5 text-[10px] text-emerald-200 hover:bg-emerald-300/20" title="Merge into main">
              <GitMerge className="h-3 w-3" /> Merge
            </button>
            <button type="button" disabled={busy} onClick={() => { if (window.confirm("Remove this worktree and delete its branch?")) void remove(); }} className="shrink-0 rounded-md border border-white/10 p-1 text-slate-600 hover:border-rose-300/30 hover:text-rose-200" title="Remove worktree">
              <Trash2 className="h-3 w-3" />
            </button>
          </>
        )}
      </div>

      {detail && <div className="shrink-0 border-b border-white/[0.06] bg-white/[0.02] px-3 py-1 text-[10px] text-slate-500">{detail}</div>}

      <div ref={scrollRef} onScroll={({ currentTarget: el }) => {
        followOutput.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }} className="tab-scroll min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {!lines.length && (
          <div className="flex h-full items-center justify-center">
            <div className="max-w-sm text-center">
              <p className="text-xs text-slate-400">
                {record ? `Ask this agent to work inside its own checkout (${record.branch}).` : 'Ask the main workspace agent.'}
              </p>
              {!record && <p className="mt-1 text-[10px] text-slate-600">Create a worktree tab to run agents in parallel.</p>}
            </div>
          </div>
        )}
        {lines.map((line, index) => (
          <div
            key={index}
            className={
              line.role === 'user'
                ? 'ml-auto max-w-[85%] rounded-2xl rounded-br-sm bg-pink-300/15 px-3 py-2 text-xs text-pink-50'
                : line.role === 'agent'
                  ? 'max-w-[90%] rounded-2xl rounded-bl-sm bg-white/[0.06] px-3 py-2 text-xs text-slate-200'
                  : 'rounded-lg bg-black/40 px-2.5 py-1.5 font-mono text-[10px] leading-relaxed text-slate-500'
            }
          >
            <pre className="whitespace-pre-wrap break-words font-sans">{line.text}</pre>
          </div>
        ))}
      </div>

      {approval && <AgentApproval approval={approval} onDecision={approved => {
        if (socketRef.current?.readyState !== WebSocket.OPEN) return;
        socketRef.current.send(JSON.stringify({ type: 'approval_response', resolveId: approval.resolveId, approved }));
        setApproval(null);
      }} />}
      <div className="relative flex shrink-0 items-center gap-2 border-t border-white/[0.07] px-3 py-2">
        {engine === 'alisa' && commands.menu}
        <textarea rows={2} aria-label="Message this agent"
          value={input}
          onChange={event => commands.change(event.target.value)}
          onKeyDown={event => { if (engine === 'alisa' && commands.key(event)) return; if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }}
          placeholder={engine === 'alisa' ? 'Message this agent · / commands · Shift+Enter for a new line' : 'Message external CLI'}
          className="min-w-0 max-h-48 resize-y flex-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-xs text-slate-200 outline-none placeholder:text-slate-600 focus:border-pink-300/40"
        />
        {busy
          ? <button type="button" onClick={stop} disabled={stopping || !connected || !runIdRef.current} className="flex shrink-0 items-center gap-1 rounded-lg bg-rose-300/15 px-3 py-2 text-xs text-rose-200 hover:bg-rose-300/25 disabled:opacity-50"><Square className="h-3 w-3 fill-current" /> {stopping ? 'Stopping…' : 'Stop'}</button>
          : <button type="button" onClick={submit} disabled={!input.trim() || !connected} className="flex shrink-0 items-center gap-1 rounded-lg bg-pink-300/80 px-3 py-2 text-xs font-semibold text-[#171923] disabled:opacity-40"><Send className="h-3 w-3" /> Send</button>}
      </div>
    </div>
  );
}
