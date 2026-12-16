import { useSyncExternalStore } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  coreApi,
  coreAvailable,
  onTerminalEvent,
  withoutTerminalQueries,
  type TerminalAgent,
  type TerminalEvent,
  type TerminalRequest,
  type TerminalSessionInfo,
  type TerminalStatus,
} from './core-api';
import {
  INTERRUPTED_AGENTS_KEY,
  mergeInterrupted,
  readRecords,
  RUNNING_AGENTS_KEY,
  splitInterrupted,
  writeRecords,
  type AgentRecord,
} from './agent-resume';
import { appFocused, trackAppFocus } from './desktop-window';

/**
 * Every terminal session the Rust core runs, for the whole window.
 *
 * Sessions outlive the views that show them: switching agent tabs or worktrees
 * detaches a terminal's screen and attaches it again later, exactly as it was.
 * Only closing a session (or removing its worktree) stops it. After a webview
 * reload the screens are rebuilt from the core's scrollback, skipping output
 * the snapshot already holds (`seq`).
 */

export interface TerminalEntry {
  id: string;
  info: TerminalSessionInfo;
  status: TerminalStatus | null;
  /** Why it ended, once the process is gone. */
  ended: string | null;
  error: string | null;
  /** Last output chunk applied. */
  seq: number;
}

interface Screen {
  term: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
}

type StatusListener = (entry: TerminalEntry, previous: TerminalStatus | null) => void;

const PENDING_LIMIT = 600_000;
const IS_WINDOWS = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
const FONT = "'Cascadia Mono', 'Cascadia Code', Consolas, 'JetBrains Mono', Menlo, monospace, 'Leelawadee UI', Tahoma";

const THEME = {
  background: '#0b162b',
  foreground: '#ebece5',
  cursor: '#f4cd81',
  cursorAccent: '#0b162b',
  selectionBackground: '#96caff45',
  black: '#1b1f29', red: '#f87171', green: '#4ade80', yellow: '#facc15',
  blue: '#60a5fa', magenta: '#f472b6', cyan: '#22d3ee', white: '#d4d8e1',
  brightBlack: '#5b6475', brightRed: '#fca5a5', brightGreen: '#86efac', brightYellow: '#fde047',
  brightBlue: '#93c5fd', brightMagenta: '#f9a8d4', brightCyan: '#67e8f9', brightWhite: '#f8fafc',
};

class TerminalStore {
  private entries = new Map<string, TerminalEntry>();
  private screens = new Map<string, Screen>();
  /** Output for sessions with no screen yet. */
  private pending = new Map<string, string>();
  /** Output that arrived before its session was known. */
  private early = new Map<string, Array<{ seq: number; data: string }>>();
  /** Sessions restored from a snapshot: their screens need a redraw. */
  private replayed = new Set<string>();
  private visible = new Set<string>();
  private listeners = new Set<() => void>();
  private statusListeners = new Set<StatusListener>();
  private exitWaiters = new Map<string, Array<() => void>>();
  private snapshot: TerminalEntry[] = [];
  private ready: Promise<void> | null = null;
  private agentList: Promise<TerminalAgent[]> | null = null;
  /** Per owner: the session each pane shows. */
  readonly selection = new Map<string, string[]>();

  init(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      if (!coreAvailable()) return;
      void trackAppFocus();
      await onTerminalEvent(event => this.handle(event));
      const list = await coreApi.terminalList().catch(() => null);
      for (const snapshot of list ?? []) {
        if (this.entries.has(snapshot.id)) continue;
        this.replayed.add(snapshot.id);
        this.pending.set(snapshot.id, snapshot.output);
        this.add(snapshot, snapshot.status ?? null, snapshot.seq);
      }
      // Agents saved as running that the core no longer has ended with the
      // app: their tabs offer to resume them. (Only with a real list: a failed
      // call says nothing about what survived.)
      if (list) {
        const { running, interrupted } = splitInterrupted(readRecords(RUNNING_AGENTS_KEY), new Set(list.map(item => item.id)));
        writeRecords(RUNNING_AGENTS_KEY, running);
        if (interrupted.length) writeRecords(INTERRUPTED_AGENTS_KEY, mergeInterrupted(readRecords(INTERRUPTED_AGENTS_KEY), interrupted, Date.now()));
      }
      this.changed();
    })();
    return this.ready;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  }

  /** On screen: shown in a pane and the app window is in front. */
  isVisible(id: string): boolean {
    return this.visible.has(id) && appFocused();
  }

  agents(): Promise<TerminalAgent[]> {
    if (!this.agentList) this.agentList = coreApi.terminalAgents().catch(() => []);
    return this.agentList;
  }

  refreshAgents(): Promise<TerminalAgent[]> {
    this.agentList = null;
    return this.agents();
  }

  async start(request: TerminalRequest): Promise<TerminalEntry> {
    await this.init();
    const info = await coreApi.terminalStart(request);
    if (request.agent && !request.install) {
      writeRecords(RUNNING_AGENTS_KEY, [...readRecords(RUNNING_AGENTS_KEY).filter(record => record.id !== info.id), {
        id: info.id,
        owner: request.owner ?? info.owner,
        agent: request.agent,
        label: info.label ?? request.agent,
        options: request.options ?? [],
        startedAt: Date.now(),
      }]);
    }
    // The started event normally comes first; it may not have been delivered yet.
    return this.entries.get(info.id) ?? this.add(info, info.pty ? 'idle' : null, 0, true);
  }

  /** Agents that were running in `owner`'s tab when the app last closed. */
  interrupted(matches: (owner: string) => boolean): AgentRecord[] {
    return readRecords(INTERRUPTED_AGENTS_KEY).filter(record => matches(record.owner));
  }

  /** Forget offers to resume (resumed or dismissed). */
  dismissInterrupted(ids: string[]) {
    const drop = new Set(ids);
    writeRecords(INTERRUPTED_AGENTS_KEY, readRecords(INTERRUPTED_AGENTS_KEY).filter(record => !drop.has(record.id)));
    this.changed();
  }

  private forgetRunning(id: string) {
    const saved = readRecords(RUNNING_AGENTS_KEY);
    if (saved.some(record => record.id === id)) writeRecords(RUNNING_AGENTS_KEY, saved.filter(record => record.id !== id));
  }

  input(id: string, data: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.ended) return;
    void coreApi.terminalInput(id, data).catch(error => this.fail(id, error));
  }

  /** Stop a session and forget it. */
  async close(id: string) {
    const entry = this.entries.get(id);
    if (entry && !entry.ended) {
      const exited = this.waitForExit(id, 5000);
      await coreApi.terminalStop(id, 'Closed tab').catch(() => false);
      await exited;
    }
    this.forget(id);
  }

  /** Stop every session of one owner (before its worktree is removed). */
  async closeOwner(owner: string) {
    await Promise.all([...this.entries.values()].filter(entry => entry.info.owner === owner).map(entry => this.close(entry.id)));
    this.selection.delete(owner);
  }

  /**
   * Show a session's screen inside `container`. Returns the detach function;
   * detaching keeps the session and its screen.
   */
  attach(id: string, container: HTMLElement, options: { focus?: boolean } = {}): () => void {
    const entry = this.entries.get(id);
    if (!entry) return () => undefined;
    let screen = this.screens.get(id);
    if (screen) {
      container.appendChild(screen.host);
    } else {
      screen = this.createScreen(entry, container);
    }
    const current = screen;
    this.visible.add(id);
    const refit = () => {
      if (!current.host.isConnected || current.host.clientWidth === 0) return;
      try { current.fit.fit(); } catch { /* Not measurable yet. */ }
    };
    refit();
    if (this.replayed.delete(id) && entry.info.pty && !entry.ended) {
      // The replayed tail may start mid-screen; a size change makes the
      // terminal on the other end redraw everything.
      const { cols, rows } = current.term;
      void coreApi.terminalResize(id, Math.max(20, cols - 1), rows)
        .then(() => coreApi.terminalResize(id, cols, rows))
        .catch(() => undefined);
    }
    if (options.focus !== false) current.term.focus();
    const observer = new ResizeObserver(() => refit());
    observer.observe(container);
    return () => {
      observer.disconnect();
      this.visible.delete(id);
      if (current.host.parentElement === container) container.removeChild(current.host);
    };
  }

  focus(id: string) {
    this.screens.get(id)?.term.focus();
  }

  /**
   * Paste text into a session and submit it, as if the user pasted it. With a
   * screen, xterm wraps it in bracketed-paste markers when the program asked
   * for them, so a multi-line note arrives as one message, not line by line.
   */
  paste(id: string, text: string, submit = true) {
    const entry = this.entries.get(id);
    if (!entry || entry.ended) return false;
    const screen = this.screens.get(id);
    if (screen) screen.term.paste(text);
    // Agents (Claude Code, Codex…) turn bracketed paste on; without a screen, assume it.
    else this.input(id, `\x1b[200~${text}\x1b[201~`);
    if (submit) window.setTimeout(() => this.input(id, '\r'), 120);
    return true;
  }

  /** Clear the screen and scrollback (the session keeps running). */
  clear(id: string) {
    this.screens.get(id)?.term.clear();
    this.pending.delete(id);
  }

  private createScreen(entry: TerminalEntry, container: HTMLElement): Screen {
    const host = document.createElement('div');
    host.className = 'alisa-xterm';
    host.style.width = '100%';
    host.style.height = '100%';
    container.appendChild(host);
    const term = new Terminal({
      fontFamily: FONT,
      fontSize: 12,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 8000,
      theme: THEME,
      // Plain-text sessions print bare newlines.
      convertEol: !entry.info.pty,
      windowsPty: IS_WINDOWS && entry.info.pty ? { backend: 'conpty' } : undefined,
      rightClickSelectsWord: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      // Ctrl+C copies when text is selected, else it interrupts.
      if ((event.ctrlKey || event.metaKey) && key === 'c' && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined);
        term.clearSelection();
        return false;
      }
      // Ctrl+V / Ctrl+Shift+V: let the browser paste (xterm handles the paste event).
      if ((event.ctrlKey || event.metaKey) && key === 'v') return false;
      return true;
    });
    const id = entry.id;
    term.onData(data => this.input(id, data));
    term.onBinary(data => this.input(id, data));
    term.onResize(({ cols, rows }) => {
      const current = this.entries.get(id);
      if (current?.info.pty && !current.ended) void coreApi.terminalResize(id, cols, rows).catch(() => undefined);
    });
    const backlog = this.pending.get(id);
    this.pending.delete(id);
    if (backlog) term.write(withoutTerminalQueries(backlog));
    if (entry.ended) term.write(exitLine(entry.ended));
    const screen = { term, fit, host };
    this.screens.set(id, screen);
    return screen;
  }

  private handle(event: TerminalEvent) {
    if (event.type === 'terminal_started') {
      if (!this.entries.has(event.id)) this.add(event, event.pty ? 'idle' : null, 0, true);
      return;
    }
    const entry = this.entries.get(event.sessionId);
    if (event.type === 'terminal_output') {
      if (!entry) {
        const list = this.early.get(event.sessionId) ?? [];
        list.push({ seq: event.seq, data: event.data });
        this.early.set(event.sessionId, list.slice(-400));
        return;
      }
      this.write(entry, event.seq, event.data);
      return;
    }
    if (!entry) return;
    if (event.type === 'terminal_status') {
      const previous = entry.status;
      if (previous === event.status) return;
      entry.status = event.status;
      this.changed();
      for (const listener of this.statusListeners) listener(entry, previous);
      return;
    }
    if (event.type === 'terminal_exit') {
      entry.ended = event.reason || `exit code ${event.code ?? event.signal ?? 'unknown'}`;
    } else {
      entry.ended = event.message || 'Terminal process failed';
      entry.error = entry.ended;
    }
    entry.status = null;
    this.forgetRunning(entry.id);
    this.screens.get(entry.id)?.term.write(exitLine(entry.ended));
    for (const resolve of this.exitWaiters.get(entry.id) ?? []) resolve();
    this.exitWaiters.delete(entry.id);
    this.changed();
  }

  private write(entry: TerminalEntry, seq: number, data: string) {
    // A snapshot may already hold this chunk.
    if (seq <= entry.seq) return;
    entry.seq = seq;
    const screen = this.screens.get(entry.id);
    if (screen) {
      screen.term.write(data);
    } else {
      this.pending.set(entry.id, ((this.pending.get(entry.id) ?? '') + data).slice(-PENDING_LIMIT));
    }
  }

  private add(info: TerminalSessionInfo, status: TerminalStatus | null, seq: number, notify = false): TerminalEntry {
    const { output: _output, status: _status, seq: _seq, ...plain } = info as TerminalSessionInfo & { output?: string; status?: unknown; seq?: number };
    const entry: TerminalEntry = { id: info.id, info: plain, status, ended: null, error: null, seq };
    this.entries.set(info.id, entry);
    const early = this.early.get(info.id);
    if (early) {
      this.early.delete(info.id);
      for (const chunk of early.sort((a, b) => a.seq - b.seq)) this.write(entry, chunk.seq, chunk.data);
    }
    if (notify) this.changed();
    return entry;
  }

  private forget(id: string) {
    this.forgetRunning(id);
    this.screens.get(id)?.term.dispose();
    this.screens.get(id)?.host.remove();
    this.screens.delete(id);
    this.pending.delete(id);
    this.visible.delete(id);
    this.entries.delete(id);
    for (const [owner, panes] of this.selection) {
      if (panes.includes(id)) this.selection.set(owner, panes.filter(item => item !== id));
    }
    this.changed();
  }

  private fail(id: string, error: unknown) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.error = error instanceof Error ? error.message : String(error);
    this.changed();
  }

  private waitForExit(id: string, timeoutMs: number): Promise<void> {
    return new Promise(resolve => {
      const timer = window.setTimeout(resolve, timeoutMs);
      const list = this.exitWaiters.get(id) ?? [];
      list.push(() => { window.clearTimeout(timer); resolve(); });
      this.exitWaiters.set(id, list);
    });
  }

  private changed() {
    this.snapshot = [...this.entries.values()].map(entry => ({ ...entry }));
    for (const listener of this.listeners) listener();
  }
}

function exitLine(reason: string): string {
  return `\r\n\x1b[90m[process ended: ${reason}]\x1b[0m\r\n`;
}

export const terminalStore = new TerminalStore();

/** All sessions, re-rendering when one starts, ends or changes status. */
export function useTerminalEntries(): TerminalEntry[] {
  return useSyncExternalStore(terminalStore.subscribe, terminalStore.getSnapshot);
}

/** Combined status of an owner's sessions, for a tab's dot. */
export function ownerStatus(entries: TerminalEntry[], owner: string): { status: TerminalStatus | null; agents: number } {
  const live = entries.filter(entry => entry.info.owner === owner && !entry.ended);
  const agents = live.filter(entry => entry.info.agent).length;
  const pool = agents ? live.filter(entry => entry.info.agent) : live;
  const status = pool.some(entry => entry.status === 'attention')
    ? 'attention'
    : pool.some(entry => entry.status === 'working')
      ? 'working'
      : pool.length ? 'idle' : null;
  return { status, agents };
}

export function terminalLabel(entry: TerminalEntry, sessions: readonly TerminalEntry[]) {
  const label = (item: TerminalEntry) => item.info.label || item.info.agent || 'Shell';
  const peers = sessions.filter(item => item.info.owner === entry.info.owner && label(item) === label(entry));
  return peers.length > 1 ? label(entry) + ' #' + (peers.indexOf(entry) + 1) : label(entry);
}
