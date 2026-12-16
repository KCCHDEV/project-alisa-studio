import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bot, CheckCircle2, Columns2, Columns3, Download, Grid2x2, History, LayoutGrid, Loader2, Play, Plus, RotateCcw, Square, Terminal as TerminalIcon, Wrench, X } from 'lucide-react';
import { resumePlan } from '../../agent-resume';
import type { RunSnapshot } from '../../orchestrator-types';
import { coreApi, coreAvailable, type TerminalAgent, type TerminalRequest, type TerminalStatus } from '../../core-api';
import { terminalLabel, terminalStore, useTerminalEntries, type TerminalEntry } from '../../terminal-store';
import { TerminalHost } from '../TerminalHost.tsx';
import { paneGridClass, resizePanes } from '../../terminal-layout';
import { installingAgents, LAST_AGENT_KEY, mainOwner, ownedBy, readSetting, rememberedOptions, writeSetting } from '../../agent-workspace';
import { PaneDividers } from './PaneDividers';
import { AgentLauncher, type LaunchChoice } from './AgentLauncher.tsx';

interface AgentTerminalPaneProps {
  /** Absent means the main workspace. */
  worktreeId?: string;
  /** The open project; routing and validation follow its settings. */
  project: string;
  /** Folder the shells open in: the project or the worktree checkout. */
  cwdLabel: string;
  run?: RunSnapshot;
  /** The worktree's task; agents that take one can start with it. */
  task?: string;
  /** Agents the core knows, shared by every tab (null while loading). */
  agents: TerminalAgent[] | null;
  onAgentsChange: (agents: TerminalAgent[] | null) => void;
  /** Open the new-agent form (a parallel agent in its own worktree). */
  onNewAgent?: () => void;
  /** Show Alisa's own chat. */
  onOpenAlisa?: () => void;
  /** Set by Ctrl+Shift+T for this tab: open the launcher over the terminals. */
  launcherRequest?: number;
  onLauncherRequestDone?: () => void;
  focusRequest?: string;
  onFocusRequestDone?: () => void;
}

/** How often an install that is running checks whether its agent is there yet. */
const INSTALL_POLL_MS = 4000;

type OpenOptions = LaunchChoice;

export function statusTone(status: TerminalStatus | null | undefined, ended?: boolean): string {
  if (ended) return 'bg-slate-700';
  if (status === 'attention') return 'bg-amber-400 animate-pulse';
  if (status === 'working') return 'bg-sky-400 animate-pulse';
  if (status === 'idle') return 'bg-emerald-400';
  return 'bg-slate-500';
}

function statusText(entry: TerminalEntry): string {
  if (entry.ended) return `ended · ${entry.ended}`;
  if (entry.status === 'attention') return 'needs your input';
  if (entry.status === 'working') return 'working';
  return 'idle';
}

/**
 * Real terminals (xterm.js on a PTY in the Rust core) for one agent tab.
 *
 * Each worktree can run several sessions: a shell, Claude Code, Codex… Each
 * runs in that checkout, keeps running while other tabs are shown, and reports
 * whether it is working, idle or waiting for the user. Up to four can be
 * shown at once (side by side, or a 2×2 grid).
 */
export function AgentTerminalPane(props: AgentTerminalPaneProps) {
  const { worktreeId, project, cwdLabel, task, agents, onAgentsChange, onNewAgent, onOpenAlisa, launcherRequest, onLauncherRequestDone, focusRequest, onFocusRequestDone } = props;
  const owner = worktreeId ? `worktree:${worktreeId}` : mainOwner(project);
  const entries = useTerminalEntries();
  const sessions = useMemo(() => entries.filter(entry => ownedBy(entry.info.owner, owner)), [entries, owner]);
  const [panes, setPanes] = useState<string[]>(() => terminalStore.selection.get(owner) ?? []);
  const [focusedPane, setFocusedPane] = useState(0);
  const [lastAgent, setLastAgent] = useState<string | null>(() => readSetting(LAST_AGENT_KEY));
  const [menuOpen, setMenuOpen] = useState(false);
  // The launcher over running terminals (it is the whole tab while there are none).
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [dismissedInstalls, setDismissedInstalls] = useState<string[]>([]);
  const [starting, setStarting] = useState('');
  const [error, setError] = useState(coreAvailable() ? '' : 'The terminal runs in the Alisa desktop app.');
  const [ready, setReady] = useState(false);
  const [scripts, setScripts] = useState<{ setup: string; run: string } | null>(null);
  const [withTask, setWithTask] = useState(true);
  const hasTask = Boolean(task?.trim());
  const menuRef = useRef<HTMLDivElement | null>(null);

  const updatePanes = useCallback((next: string[]) => {
    setPanes(next);
    terminalStore.selection.set(owner, next);
  }, [owner]);

  const open = useCallback(async (options: OpenOptions = {}, pane = focusedPane) => {
    if (!project || !cwdLabel) return;
    setStarting(options.install ? `install ${options.install}` : options.script ? `${options.script} script` : options.agent || 'shell');
    setError('');
    setMenuOpen(false);
    if (options.agent) {
      writeSetting(LAST_AGENT_KEY, options.agent);
      setLastAgent(options.agent);
    }
    try {
      // Tab terminals stay until closed, like any terminal app's tabs.
      const request: TerminalRequest = { project, target: 'local', workdir: cwdLabel, owner, pty: true, cols: 120, rows: 32, persistent: true };
      if (options.agent) request.agent = options.agent;
      if (options.agent && options.options?.length) request.options = options.options;
      if (options.agent && options.task) request.task = options.task;
      if (options.script) request.script = options.script;
      if (options.install) request.install = options.install;
      const entry = await terminalStore.start(request);
      setLauncherOpen(false);
      const current = terminalStore.selection.get(owner) ?? [];
      const next = [...current];
      next[Math.min(pane, next.length)] = entry.id;
      updatePanes(next.filter(Boolean));
      setFocusedPane(Math.min(pane, next.length - 1));
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setStarting('');
    }
  }, [project, cwdLabel, owner, focusedPane, updatePanes]);

  // Load sessions (restored after a reload). A tab with no terminal shows the
  // agent launcher rather than starting a shell by itself.
  useEffect(() => {
    if (!coreAvailable()) return;
    let disposed = false;
    void terminalStore.init().then(() => { if (!disposed) setReady(true); }).catch(() => {
      if (!disposed) setError('Could not connect to the desktop terminal. Open Alisa Studio to launch agents.');
    });
    return () => { disposed = true; };
  }, []);

  // Ctrl+Shift+T, also when it switched to this tab: the workspace passes the
  // request to this tab only and clears it once shown.
  useEffect(() => {
    if (!launcherRequest) return;
    setLauncherOpen(true);
    onLauncherRequestDone?.();
  }, [launcherRequest, onLauncherRequestDone]);

  const showLauncher = ready && (launcherOpen || (panes.length === 0 && sessions.length === 0));
  // Agents that were running here when the app closed (read again on every store change).
  const interrupted = useMemo(
    () => (ready ? terminalStore.interrupted(recordOwner => ownedBy(recordOwner, owner)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, owner, entries],
  );

  // An install terminal in this tab: look for its agent while the installer
  // runs, then offer to start it. The shell stays open after the command, so
  // "runs" means busy (or just started); once it goes quiet, or after a long
  // while, the launcher offers Install again instead of "Installing" forever.
  const installSessions = sessions.filter(entry => entry.info.install);
  const installingIds = installingAgents(installSessions, agents, Date.now());
  const waitingKey = installingIds.join(',');
  const wasWaiting = useRef('');
  useEffect(() => {
    const refresh = () => { void terminalStore.refreshAgents().then(onAgentsChange).catch(() => undefined); };
    // An installer that just went quiet: one last look.
    if (wasWaiting.current && !waitingKey) refresh();
    wasWaiting.current = waitingKey;
    if (!waitingKey) return;
    // Each refresh renders this pane again, which also re-reads the clock above.
    const timer = setInterval(refresh, INSTALL_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingKey, onAgentsChange]);
  const justInstalled = [...new Set(installSessions.map(entry => entry.info.install as string))]
    .map(id => agents?.find(agent => agent.id === id))
    .filter((agent): agent is TerminalAgent => Boolean(agent?.installed) && !dismissedInstalls.includes(agent!.id));

  // The project's setup/run commands, read when the menu or the launcher opens
  // so a change in Settings → Worktrees shows up without a reload.
  useEffect(() => {
    if (!(menuOpen || showLauncher) || !project || !coreAvailable()) return;
    let disposed = false;
    void coreApi.project(project)
      .then(view => { if (!disposed) setScripts({ setup: view.settings.worktree?.setupCommand ?? '', run: view.settings.worktree?.runCommand ?? '' }); })
      .catch(() => { if (!disposed) setScripts({ setup: '', run: '' }); });
    return () => { disposed = true; };
  }, [menuOpen, showLauncher, project]);

  // Keep the panes on sessions that still exist; show something when possible.
  useEffect(() => {
    if (!ready) return;
    const known = new Set(sessions.map(entry => entry.id));
    let next = panes.filter(id => known.has(id));
    if (next.length === 0 && sessions.length) next = [sessions[sessions.length - 1].id];
    if (next.join() !== panes.join()) updatePanes(next);
    if (focusedPane >= Math.max(1, next.length)) setFocusedPane(0);
  }, [ready, sessions, panes, focusedPane, updatePanes]);

  const select = useCallback((id: string) => {
    setLauncherOpen(false);
    const next = [...panes];
    const existing = next.indexOf(id);
    if (existing >= 0) {
      setFocusedPane(existing);
      terminalStore.focus(id);
      return;
    }
    next[Math.min(focusedPane, Math.max(0, next.length - 1))] = id;
    updatePanes(next);
  }, [panes, focusedPane, updatePanes]);

  useEffect(() => {
    if (!focusRequest || !ready || !sessions.some(entry => entry.id === focusRequest)) return;
    setLauncherOpen(false);
    select(focusRequest);
    onFocusRequestDone?.();
  }, [focusRequest, onFocusRequestDone, ready, select, sessions]);

  /** Show `count` terminals: running hidden sessions fill new slots first, then new shells. */
  const setLayout = useCallback(async (count: number) => {
    const hidden = sessions.filter(entry => !entry.ended && !panes.includes(entry.id)).map(entry => entry.id);
    const { panes: next, missing } = resizePanes(panes, focusedPane, count, hidden);
    updatePanes(next);
    setFocusedPane(Math.max(0, next.indexOf(panes[focusedPane] ?? next[0])));
    for (let slot = 0; slot < missing; slot += 1) {
      await open({}, next.length + slot);
    }
  }, [sessions, panes, focusedPane, updatePanes, open]);

  const close = useCallback((id: string) => {
    void terminalStore.close(id);
  }, []);

  const restart = useCallback((entry: TerminalEntry) => {
    const pane = Math.max(0, panes.indexOf(entry.id));
    // A restarted agent does not get its task again (nor a bypass mode); a script or an install runs again.
    void terminalStore.close(entry.id).then(() => open({ agent: entry.info.agent ?? undefined, script: entry.info.script ?? undefined, install: entry.info.install ?? undefined }, pane));
  }, [panes, open]);

  // The menu closes on a click elsewhere or Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const selectedId = panes[focusedPane];
  useEffect(() => {
    if (selectedId) document.querySelector('[data-terminal-id="' + CSS.escape(selectedId) + '"]')
      ?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [selectedId]);

  const installed = (agents ?? []).filter(agent => agent.installed);
  const missing = (agents ?? []).filter(agent => !agent.installed);
  const refreshAgents = useCallback(() => {
    onAgentsChange(null);
    void terminalStore.refreshAgents().then(onAgentsChange).catch(() => onAgentsChange([]));
  }, [onAgentsChange]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#080a0f]">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-white/[0.06] px-2 text-[10px]">
        <div className="tab-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sessions.map(entry => {
            const shown = panes.includes(entry.id);
            const label = terminalLabel(entry, sessions);
            return (
              <div
                key={entry.id} data-terminal-id={entry.id}
                className={'group flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 ' + (shown ? 'border-white/15 bg-white/[0.07] text-slate-100' : 'border-transparent text-slate-500 hover:bg-white/[0.04] hover:text-slate-300')}
                title={`${label} — ${statusText(entry)}`}
              >
                <button type="button" onClick={() => select(entry.id)} className="flex items-center gap-1.5">
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusTone(entry.status, Boolean(entry.ended))}`} />
                  {entry.info.agent ? <Bot className="h-3 w-3 shrink-0" /> : entry.info.install ? <Download className="h-3 w-3 shrink-0" /> : entry.info.script === 'setup' ? <Wrench className="h-3 w-3 shrink-0" /> : entry.info.script === 'run' ? <Play className="h-3 w-3 shrink-0" /> : <TerminalIcon className="h-3 w-3 shrink-0" />}
                  <span className="max-w-[140px] truncate">{label}</span>
                </button>
                <button type="button" onClick={() => close(entry.id)} className="rounded p-0.5 text-slate-600 opacity-60 hover:text-slate-200 group-hover:opacity-100" title={entry.ended ? 'Close' : 'Stop and close'}>
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
        </div>
          <div ref={menuRef} className="relative shrink-0">
            <button
              type="button"
              disabled={!ready || !!starting}
              onClick={() => setMenuOpen(value => !value)}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200 disabled:opacity-40"
              title="New terminal or agent in this checkout"
            >
              {starting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
              {starting ? `starting ${starting}…` : 'New'}
            </button>
            {menuOpen && (
              <div className="absolute right-0 top-6 z-30 max-h-[55vh] w-56 overflow-y-auto rounded-lg border border-white/10 bg-[#141924] py-1 text-[11px] shadow-xl">
                <button type="button" onClick={() => { setMenuOpen(false); setLauncherOpen(true); }} data-open-launcher className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/[0.06]">
                  <LayoutGrid className="h-3.5 w-3.5 text-pink-300" /> All agents and options…
                </button>
                <button type="button" onClick={() => void open()} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/[0.06]">
                  <TerminalIcon className="h-3.5 w-3.5 text-slate-400" /> Shell
                </button>
                {([['setup', 'Setup script', Wrench], ['run', 'Run script', Play]] as const).map(([script, label, Icon]) => {
                  const command = scripts?.[script] ?? '';
                  return (
                    <button
                      key={script}
                      type="button"
                      disabled={scripts !== null && !command}
                      onClick={() => void open({ script })}
                      title={command ? command : 'Set it in Settings → Worktrees'}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/[0.06] disabled:text-slate-600 disabled:hover:bg-transparent"
                    >
                      <Icon className="h-3.5 w-3.5 text-sky-300" /> {label}
                      <span className="ml-auto max-w-[7rem] truncate font-mono text-[9px] text-slate-600">{scripts === null ? '…' : command || 'not set'}</span>
                    </button>
                  );
                })}
                {installed.length > 0 && <div className="mt-1 border-t border-white/[0.06] px-3 pb-0.5 pt-1.5 text-[9px] uppercase tracking-wider text-slate-600">Agents</div>}
                {installed.length > 0 && hasTask && (
                  <label className="flex cursor-pointer items-start gap-2 px-3 py-1 text-[10px] text-slate-400" title={task}>
                    <input type="checkbox" checked={withTask} onChange={event => setWithTask(event.target.checked)} className="mt-0.5 accent-pink-300" />
                    <span className="min-w-0">Start with this worktree's task<span className="block truncate text-slate-600">{task}</span></span>
                  </label>
                )}
                {installed.map(agent => {
                  const giveTask = hasTask && withTask && agent.takesTask;
                  // The options this agent last started with (never a bypass: that is picked in the launcher each time).
                  const options = rememberedOptions(agent);
                  const optionLabels = (agent.options ?? []).filter(option => options.includes(option.id)).map(option => option.label);
                  return (
                    <button key={agent.id} type="button" onClick={() => void open({ agent: agent.id, options, task: giveTask ? task : undefined })} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/[0.06]" title={[hasTask && withTask && !agent.takesTask ? `${agent.label} starts without the task; paste it in` : '', optionLabels.length ? `Starts with: ${optionLabels.join(', ')}` : ''].filter(Boolean).join(' · ') || undefined}>
                      <Bot className="h-3.5 w-3.5 text-pink-300" /> {agent.label}
                      {giveTask && <span className="rounded bg-pink-300/10 px-1 text-[9px] text-pink-200">+ task</span>}
                      {optionLabels.length > 0 && <span className="truncate rounded bg-white/[0.06] px-1 text-[9px] text-slate-400">{optionLabels.join(', ')}</span>}
                      <span className="ml-auto font-mono text-[9px] text-slate-600">{agent.command}</span>
                    </button>
                  );
                })}
                {missing.length > 0 && (
                  <button type="button" onClick={() => { setMenuOpen(false); setLauncherOpen(true); }} className="w-full border-t border-white/[0.06] px-3 py-1.5 text-left text-[9px] leading-relaxed text-slate-600 hover:text-slate-300" title={missing.map(agent => agent.command).join(', ')}>
                    {missing.length} more agent{missing.length === 1 ? '' : 's'} to install…
                  </button>
                )}
                <button type="button" onClick={refreshAgents} className="w-full border-t border-white/[0.06] px-3 py-1 text-left text-[9px] text-slate-500 hover:text-slate-300">
                  Look for agents again
                </button>
              </div>
            )}
          </div>
        <span className="hidden min-w-0 max-w-[30%] truncate text-slate-600 md:inline" title={cwdLabel}>{cwdLabel}</span>
        <div className="flex shrink-0 items-center rounded-md border border-white/[0.08]" role="group" aria-label="Terminal layout">
          {([[1, Square, 'One terminal'], [2, Columns2, 'Two side by side'], [3, Columns3, 'Three side by side'], [4, Grid2x2, 'Four in a grid']] as const).map(([count, Icon, label]) => (
            <button
              key={count}
              type="button"
              onClick={() => void setLayout(count)}
              disabled={!ready || sessions.length === 0 || !!starting}
              aria-pressed={Math.max(1, panes.length) === count}
              title={label}
              className={'p-1 transition disabled:opacity-30 ' + (Math.max(1, panes.length) === count ? 'bg-white/[0.10] text-white' : 'text-slate-500 hover:text-slate-200')}
            >
              <Icon className="h-3 w-3" />
            </button>
          ))}
        </div>
      </div>

      {error && <div className="shrink-0 border-b border-rose-300/20 bg-rose-300/10 px-3 py-1.5 text-[10px] text-rose-200">{error}</div>}

      {justInstalled.map(agent => (
        <div key={agent.id} className="flex shrink-0 items-center gap-2 border-b border-emerald-300/20 bg-emerald-300/[0.07] px-3 py-1.5 text-[11px] text-emerald-100" data-installed-banner={agent.id}>
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" />
          <span className="min-w-0 flex-1 truncate">{agent.label} is installed.</span>
          <button type="button" disabled={!!starting} onClick={() => { setDismissedInstalls(ids => [...ids, agent.id]); void open({ agent: agent.id, options: rememberedOptions(agent) }); }} className="flex items-center gap-1 rounded-md bg-emerald-300/20 px-2 py-0.5 text-emerald-50 hover:bg-emerald-300/30 disabled:opacity-50">
            <Play className="h-3 w-3" /> Start {agent.label}
          </button>
          <button type="button" onClick={() => { setDismissedInstalls(ids => [...ids, agent.id]); setLauncherOpen(true); }} className="rounded-md px-2 py-0.5 text-emerald-200/80 hover:bg-emerald-300/10">With options…</button>
          <button type="button" onClick={() => setDismissedInstalls(ids => [...ids, agent.id])} className="rounded p-0.5 text-emerald-200/60 hover:text-emerald-50" aria-label="Dismiss"><X className="h-3 w-3" /></button>
        </div>
      ))}

      {interrupted.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-sky-300/20 bg-sky-300/[0.07] px-3 py-1.5 text-[11px] text-sky-100" data-resume-banner>
          <History className="h-3.5 w-3.5 shrink-0 text-sky-300" />
          <span className="min-w-0 flex-1 truncate">Alisa was closed while {interrupted.map(record => record.label).join(', ')} {interrupted.length === 1 ? 'was' : 'were'} running here.</span>
          {interrupted.map(record => {
            const agent = agents?.find(item => item.id === record.agent);
            const plan = resumePlan(agent, record.options);
            const missing = agents !== null && !agent?.installed;
            const hint = (plan.continues ? 'Starts it again with its last conversation in this folder' : 'Starts it again (it has no resume option Alisa can pass, so it starts fresh)')
              + (plan.dropped.length ? `. ${plan.dropped.join(', ')} is not restored: choose it again from the launcher if you want it` : '');
            return (
              <button
                key={record.id}
                type="button"
                disabled={!!starting || missing}
                onClick={() => { terminalStore.dismissInterrupted([record.id]); void open({ agent: record.agent, options: plan.options }); }}
                title={missing ? `${record.label} is not installed any more` : hint}
                className="flex items-center gap-1 rounded-md bg-sky-300/20 px-2 py-0.5 text-sky-50 hover:bg-sky-300/30 disabled:opacity-50"
                data-resume-agent={record.agent}
              >
                <RotateCcw className="h-3 w-3" /> {plan.continues ? `Resume ${record.label}` : `Start ${record.label} again`}
              </button>
            );
          })}
          <button type="button" onClick={() => terminalStore.dismissInterrupted(interrupted.map(record => record.id))} className="rounded p-0.5 text-sky-200/60 hover:text-sky-50" aria-label="Dismiss" data-dismiss-resume><X className="h-3 w-3" /></button>
        </div>
      )}

      <div className={'relative grid min-h-0 flex-1 ' + (showLauncher ? '' : paneGridClass(panes.length) + (panes.length > 1 ? ' gap-px bg-white/[0.07]' : ''))} data-panes={showLauncher ? 0 : panes.length}>
        {showLauncher && (
          <AgentLauncher
            agents={agents}
            lastAgent={lastAgent}
            folder={cwdLabel}
            isWorktree={Boolean(worktreeId)}
            task={task}
            withTask={withTask}
            onWithTaskChange={setWithTask}
            scripts={scripts}
            starting={starting}
            installing={installingIds}
            onStart={choice => void open(choice, launcherOpen ? focusedPane : 0)}
            onRefresh={refreshAgents}
            onNewAgent={onNewAgent}
            onOpenAlisa={onOpenAlisa}
            onClose={launcherOpen && sessions.length ? () => setLauncherOpen(false) : undefined}
          />
        )}
        {panes.length === 0 && !showLauncher && (
          <div className="flex flex-1 items-center justify-center gap-2 text-[11px] text-slate-600">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> {ready ? 'Opening…' : 'Connecting to the terminal…'}
          </div>
        )}
        {!showLauncher && panes.length > 1 && <PaneDividers key={panes.length} count={panes.length} />}
        {!showLauncher && panes.map((id, index) => {
          const entry = sessions.find(item => item.id === id);
          if (!entry) return null;
          return (
            <TerminalScreen
              key={id}
              entry={entry}
              focused={index === focusedPane}
              split={panes.length > 1}
              onFocus={() => setFocusedPane(index)}
              onRestart={() => restart(entry)}
              onClose={() => close(entry.id)}
            />
          );
        })}
      </div>
    </div>
  );
}

function TerminalScreen(props: { entry: TerminalEntry; focused: boolean; split: boolean; onFocus: () => void; onRestart: () => void; onClose: () => void }) {
  const { entry, focused, split, onFocus, onRestart, onClose } = props;
  return (
    <div
      onMouseDown={onFocus}
      data-terminal-pane={entry.id}
      className={'relative flex min-h-0 min-w-0 flex-col bg-[#080a0f] ' + (split && focused ? 'outline outline-1 -outline-offset-1 outline-sky-300/25' : '')}
    >
      <TerminalHost sessionId={entry.id} focused={focused} className="min-h-0 flex-1 px-2 pt-1.5" />
      {entry.ended && (
        <div className="flex shrink-0 items-center gap-2 border-t border-white/[0.06] bg-white/[0.03] px-3 py-1.5 text-[10px] text-slate-400">
          <Square className="h-3 w-3 fill-current text-slate-600" />
          <span className="min-w-0 flex-1 truncate">{entry.info.agent || entry.info.script ? `${entry.info.label} ended` : 'Shell ended'} · {entry.ended}</span>
          <button type="button" onClick={onRestart} className="flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-300 hover:bg-white/[0.08]"><RotateCcw className="h-3 w-3" /> Restart</button>
          <button type="button" onClick={onClose} className="rounded px-1.5 py-0.5 text-slate-500 hover:bg-white/[0.08] hover:text-slate-200">Close</button>
        </div>
      )}
    </div>
  );
}
