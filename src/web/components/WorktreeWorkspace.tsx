import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Bot,
  Cpu,
  FolderGit2,
  GitBranch,
  GitCompare,
  Loader2,
  RefreshCcw,
  Search,
  Settings2,
  Terminal as TerminalIcon,
  Users,
} from 'lucide-react';
import { API_BASE, WS_URL } from './WorktreeTile.tsx';
import type { RunSnapshot, WorktreeRecord, WorktreeRepoInfo } from '../orchestrator-types';
import { StudioBar } from './workspace/StudioBar';
import { Splitter } from './workspace/Splitter';
import { ProjectsRail } from './workspace/ProjectsRail.tsx';
import { AgentTabBar, type AgentTab } from './workspace/AgentTabBar.tsx';
import { AgentTerminalPane } from './workspace/AgentTerminalPane.tsx';
import { AgentChatPane } from './workspace/AgentChatPane.tsx';
import { WorktreeExplorer } from './workspace/WorktreeExplorer.tsx';
import { FileViewer, type FileEdit } from './workspace/FileViewer.tsx';
import { CloseWorktreeDialog } from './workspace/CloseWorktreeDialog.tsx';
import { PullRequestChip } from './workspace/PullRequestChip.tsx';
import { CommandPalette, ShortcutsHelp, type PaletteEntry } from './workspace/CommandPalette.tsx';
import { shortcutFor, shortcutKeys, type ShortcutAction } from '../shortcuts';
import { onFileDrag, terminalPathText } from '../desktop-window';
import { WorktreeReviewModal } from './WorktreeReviewModal.tsx';
import { SuperAgentView } from './workspace/SuperAgentView.tsx';
import { NewAgentDialog } from './workspace/NewAgentDialog.tsx';
import { AgentsPanel, type AgentRow } from './workspace/AgentsPanel.tsx';
import { terminalLabel, ownerStatus, terminalStore, useTerminalEntries } from '../terminal-store';
import { coreApi, coreAvailable, type TerminalAgent, type TerminalRequest } from '../core-api';
import { playChime } from '../audio/sound-fx';
import { fanOutTitles, LAST_AGENT_KEY, orphanedOwners, ownedBy, readSetting, tabOwner, titleFromTask, writeSetting } from '../agent-workspace';

export interface WorkspaceProject {
  path: string;
  name: string;
  active: boolean;
  isRepo: boolean;
}

interface WorktreeWorkspaceProps {
  /** Shared with the studio view so approval policy has a single source of truth. */
  yoloMode: boolean;
  yoloSaving: boolean;
  onToggleYolo: () => void;
  /** Session and model the Super Agent runs against. */
  sessionId: string;
  model: string;
  /** The open project as the studio knows it, used until the backend answers. */
  workspaceDir: string;
  onNotice: (message: string) => void;
  /** Open a recent project by path, or pick a folder. */
  onOpenProject: (path?: string) => void;
  onOpenSettings: () => void;
  /**
   * Alisa's own chat (the studio: chats, files, model, inspector), shown as
   * the Alisa tab. It stays mounted while other tabs are shown, so a draft or
   * a running answer is kept.
   */
  onToggleChats: () => void;
  alisaView: ReactNode;
}

/** The tab that shows Alisa's own chat. */
const ALISA_TAB = 'alisa';

async function getJson<T>(route: string): Promise<T> {
  const response = await fetch(`${API_BASE}${route}`, { headers: { Origin: window.location.origin } });
  const payload = await response.json() as any;
  if (!response.ok) throw new Error(payload?.error || `Request failed: ${route}`);
  return payload as T;
}

async function postJson<T>(route: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${API_BASE}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
    body: JSON.stringify(body),
  });
  const payload = await response.json() as any;
  if (!response.ok) throw new Error(payload?.error || `Request failed: ${route}`);
  return payload as T;
}

/**
 * The app's one window: projects on the left, then tabs: Alisa (the built-in
 * agent's chat), the main checkout, and one per worktree. In the checkout tabs
 * real terminals run Claude Code, Codex…; a tab with no terminal shows the
 * agent launcher.
 */
export function WorktreeWorkspace(props: WorktreeWorkspaceProps) {
  const { yoloMode, yoloSaving, onToggleYolo, sessionId, model, workspaceDir, onNotice, onOpenProject, onOpenSettings, alisaView } = props;

  const [projects, setProjects] = useState<WorkspaceProject[]>([]);
  const [repo, setRepo] = useState<WorktreeRepoInfo | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreeRecord[]>([]);
  const [runs, setRuns] = useState<RunSnapshot[]>([]);
  const [capacity, setCapacity] = useState(1);
  const [railOpen, setRailOpen] = useState(true);
  const [history, setHistory] = useState({ ids: ['main'], index: 0 });
  const activeTabId = history.ids[history.index];
  const setActiveTabId = useCallback((id: string) => {
    setHistory(old => {
      if (old.ids[old.index] === id) return old;
      const ids = [...old.ids.slice(0, old.index + 1), id].slice(-100);
      return { ids, index: ids.length - 1 };
    });
  }, []);
  const [paneMode, setPaneMode] = useState<'terminal' | 'chat'>('terminal');
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [loading, setLoading] = useState(true);
  // True once the worktree list has been read: until then a tab that is not
  // listed may just not be loaded yet, so its terminals must not be closed.
  const [synced, setSynced] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  const [agents, setAgents] = useState<TerminalAgent[] | null>(null);
  const [superAgentOpen, setSuperAgentOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [terminalFocus, setTerminalFocus] = useState<{ tabId: string; id: string } | null>(null);
  const clearTerminalFocus = useCallback(() => setTerminalFocus(null), []);
  /** A file shown over the terminals of the tab it was opened from. */
  const [openFile, setOpenFile] = useState<{ tabId: string; path: string; line?: number; status?: string } | null>(null);
  /** Bumped after a save or a commit so the explorer reloads. */
  const [filesVersion, setFilesVersion] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // Stable, so the list's focus handling runs once per opening.
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  /** Ctrl+Shift+T: that tab's launcher opens over its terminals. */
  const [launcherRequest, setLauncherRequest] = useState<{ tabId: string; n: number } | null>(null);
  const clearLauncherRequest = useCallback(() => setLauncherRequest(null), []);
  /** Bumped by Ctrl+Shift+F: the explorer switches to content search. */
  const [searchRequest, setSearchRequest] = useState(0);

  /** Worktree whose changes are open in the review (diff, notes, commit, merge). */
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  /** Worktree tab being closed: the confirm says what would be lost. */
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeError, setCloseError] = useState('');

  const sessionIdRef = useRef('');
  const socketRef = useRef<WebSocket | null>(null);
  const selectedWorkspace = useRef(workspaceDir);
  const runSnapshotReceived = useRef(false);

  const loadProjects = useCallback(async () => {
    const config = await getJson<any>('/api/config');
    sessionIdRef.current = config.sessionId || '';
    const active = config.workspaceDir as string;
    const recents = (config.recentWorkspaces || []) as string[];
    const paths = [active, ...recents.filter(item => item !== active)];
    setProjects(paths.map(item => ({
      path: item,
      name: item.split(/[\\/]/).filter(Boolean).pop() || item,
      active: item === active,
      isRepo: true,
    })));
  }, []);

  const loadWorktrees = useCallback(async () => {
    const payload = await getJson<any>('/api/worktrees');
    setRepo({
      repoRoot: payload.repoRoot ?? null,
      worktreeRoot: payload.worktreeRoot ?? null,
      baseRef: payload.baseRef ?? null,
      branches: payload.branches ?? [],
      available: payload.available === true,
      reason: payload.reason,
    });
    setWorktrees(payload.worktrees ?? []);
    if (!runSnapshotReceived.current) setRuns(payload.runs ?? []);
    setCapacity(payload.capacity ?? 1);
    setSynced(true);
    setError('');
  }, []);

  // As the first screen this can mount before the backend is up; the socket
  // below calls this again each time it connects, so a failed first load heals.
  const reload = useCallback(async () => {
    try {
      await loadProjects();
      await loadWorktrees();
    } catch (err) {
      setError(err instanceof Error ? `${err.message} · retrying when the backend is up` : 'Unable to load the workspace');
    } finally {
      setLoading(false);
    }
  }, [loadProjects, loadWorktrees]);

  useEffect(() => { void reload(); }, [reload]);

  /**
   * This view keeps its own socket so it can see every agent at once.
   * Events are routed by runId, which is what makes multi-agent tabs possible.
   */
  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (closed) return;
      const socket = new WebSocket(WS_URL);
      socketRef.current = socket;
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: 'orchestrator_request' }));
        void reload();
      };
      socket.onclose = () => {
        runSnapshotReceived.current = false;
        if (!closed) retry = setTimeout(connect, 1200);
      };
      socket.onmessage = event => {
        try {
          const payload = JSON.parse(String(event.data));
          if (payload.type === 'orchestrator_snapshot') {
            runSnapshotReceived.current = true;
            setRuns(payload.runs);
          } else if (payload.type === 'orchestrator_run_started' || payload.type === 'orchestrator_run_updated') {
            setRuns(current => [payload.run, ...current.filter(run => run.id !== payload.run.id)]);
            if (payload.type === 'orchestrator_run_started' && payload.run.workspace === selectedWorkspace.current) {
              void playChime('start');
              if (payload.run.worktreeId) void loadWorktrees().catch(() => undefined);
            }
          } else if (payload.type === 'orchestrator_run_finished') {
            setRuns(current => current.filter(run => run.id !== payload.run.id));
            if (payload.run.workspace === selectedWorkspace.current) {
              if (payload.run.status === 'done') void playChime('success');
              if (payload.run.status === 'error') void playChime('error');
            }
            void loadWorktrees().catch(() => undefined);
          }
        } catch { /* Ignore malformed frames. */ }
      };
    };
    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [loadWorktrees, reload]);

  const project = projects.find(item => item.active)?.path || repo?.repoRoot || workspaceDir;
  useEffect(() => { selectedWorkspace.current = project; }, [project]);
  const projectRuns = useMemo(() => runs.filter(run => run.workspace === project), [runs, project]);
  const refreshWorktrees = useCallback(() => { void loadWorktrees().catch(() => undefined); }, [loadWorktrees]);

  const tabs = useMemo<AgentTab[]>(() => {
    const alisa: AgentTab = { id: ALISA_TAB, kind: 'alisa', title: 'Alisa', record: undefined, run: undefined };
    const main: AgentTab = { id: 'main', kind: 'main', title: 'Main workspace', record: undefined, run: undefined };
    const rest = worktrees.map<AgentTab>(record => ({
      id: record.id,
      kind: 'worktree',
      title: record.title,
      record,
      run: projectRuns.find(run => run.worktreeId === record.id),
    }));
    return [alisa, main, ...rest];
  }, [worktrees, projectRuns]);

  const activeTab = useMemo(() => tabs.find(tab => tab.id === activeTabId) ?? tabs[1], [tabs, activeTabId]);
  const activeWorktree = activeTab?.record;
  const onAlisa = activeTab?.kind === 'alisa';
  const checkoutTabs = useMemo(() => tabs.filter(tab => tab.kind !== 'alisa'), [tabs]);
  const viewedFile = openFile && openFile.tabId === activeTab?.id ? openFile : null;
  // Unsaved edits by tab and file: a tab switch unmounts the viewer, its edit
  // waits here and comes back with it.
  const fileEdits = useRef(new Map<string, FileEdit>());
  const editKey = viewedFile ? `${viewedFile.tabId}|${viewedFile.path}` : '';
  const onEditChange = useCallback((edit: FileEdit | null) => {
    if (!editKey) return;
    if (edit) fileEdits.current.set(editKey, edit);
    else fileEdits.current.delete(editKey);
  }, [editKey]);
  /** Open a file, asking first when the open one has an unsaved edit. */
  const openFileAt = useCallback((next: { tabId: string; path: string; line?: number; status?: string }) => {
    if (openFile && (openFile.tabId !== next.tabId || openFile.path !== next.path)) {
      const key = `${openFile.tabId}|${openFile.path}`;
      if (fileEdits.current.has(key)) {
        if (!window.confirm(`${openFile.path} has unsaved changes. Discard them and open ${next.path}?`)) return;
        fileEdits.current.delete(key);
      }
    }
    setOpenFile(next);
  }, [openFile]);

  // Terminal agents (Claude Code, Codex… in a PTY) keep running across tab
  // switches; each tab shows whether its agents work, idle or need the user.
  const terminalEntries = useTerminalEntries();
  const terminalStatus = useMemo(() => Object.fromEntries(checkoutTabs.map(tab => [tab.id, ownerStatus(terminalEntries, tabOwner(tab.id, project))])), [checkoutTabs, terminalEntries, project]);
  const agentRows: AgentRow[] = projectRuns.map(run => ({
    id: run.id,
    name: run.coordinator ? 'Super Agent' : run.engine === 'cli' ? 'CLI agent' : 'Alisa',
    location: run.label,
    status: run.detail === 'Stopped by user' || run.detail === 'Coordinator stopped' ? 'stopping' : run.status,
    detail: run.detail,
    onOpen: () => {
      if (run.coordinator) setSuperAgentOpen(true);
      else { setActiveTabId(run.worktreeId ?? 'main'); setPaneMode('chat'); }
    },
    onInterrupt: run.detail === 'Stopped by user' || run.detail === 'Coordinator stopped' ? undefined : () => {
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'abort_task', runId: run.id }));
      else onNotice('Agent controls are reconnecting');
    },
  }));
  for (const entry of terminalEntries) {
    if (entry.ended || !entry.info.agent) continue;
    const tab = checkoutTabs.find(item => ownedBy(entry.info.owner, tabOwner(item.id, project)));
    if (!tab) continue;
    agentRows.push({
      id: entry.id,
      name: terminalLabel(entry, terminalEntries),
      location: tab.title,
      status: entry.status === 'attention' ? 'needs input' : entry.status ?? 'idle',
      onOpen: () => { setActiveTabId(tab.id); setPaneMode('terminal'); setTerminalFocus({ tabId: tab.id, id: entry.id }); },
      onInterrupt: () => terminalStore.input(entry.id, '\x03'),
      interruptLabel: 'Interrupt',
    });
  }
  const priority: Record<string, number> = { 'needs input': 0, stopping: 1, running: 2, working: 2, queued: 3, idle: 4 };
  agentRows.sort((left, right) => (priority[left.status] ?? 5) - (priority[right.status] ?? 5));
  // Notices for agents that need you are raised by AppV2, from any view.
  useEffect(() => {
    if (!coreAvailable()) return;
    void terminalStore.init().then(() => terminalStore.agents()).then(setAgents).catch(() => setAgents([]));
  }, []);

  // Agents edit and commit from their terminals: keep the change counts,
  // Changes and Create PR current (every 15 s while shown, on focus, and when
  // an agent stops working).
  useEffect(() => {
    if (!project) return;
    const refresh = () => { if (document.visibilityState === 'visible') void loadWorktrees().catch(() => undefined); };
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener('focus', refresh);
    const stop = terminalStore.onStatus((entry, previous) => { if (previous === 'working' && entry.status !== 'working') refresh(); });
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); stop(); };
  }, [loadWorktrees, project]);

  // A worktree that is gone (merged or removed), or a project you left, takes
  // its terminals with it.
  useEffect(() => {
    if (loading || creating || !synced || !project) return;
    const orphaned = orphanedOwners(terminalEntries.map(entry => entry.info.owner), checkoutTabs.map(tab => tabOwner(tab.id, project)));
    for (const owner of orphaned) void terminalStore.closeOwner(owner);
  }, [loading, creating, synced, project, checkoutTabs, terminalEntries]);

  // Opening another project asks first when agents are running (AppV2's
  // chooseWorkspace does, for every way of switching).
  const openProject = useCallback((path?: string) => onOpenProject(path), [onOpenProject]);

  /** One worktree for the task, with its agent (and the setup script) started in it. */
  const startWorktree = useCallback(async (task: string, title: string, agentId: string, options: string[]): Promise<{ created: WorktreeRecord; notes: string[] }> => {
    const created = await postJson<WorktreeRecord>('/api/worktrees', { title, prompt: task });
    // Its tab must exist before its terminals do: terminals of a worktree that
    // is not in the list are closed as orphans (see the effect above).
    await loadWorktrees();
    const notes = [`Created worktree ${created.branch}`];
    const copied = created.setup?.copied.length ?? 0;
    if (copied) notes.push(`copied ${copied} file${copied === 1 ? '' : 's'} (${created.setup!.copied.slice(0, 3).join(', ')}${copied > 3 ? '…' : ''})`);
    if (created.setup?.skipped.length) notes.push(`skipped ${created.setup.skipped.map(item => `${item.path}: ${item.reason}`).join('; ')}`);
    if (coreAvailable() && project) {
      const owner = `worktree:${created.id}`;
      const base: TerminalRequest = { project, target: 'local', workdir: created.path, owner, pty: true, cols: 120, rows: 32, persistent: true };
      const panes: string[] = [];
      // The chosen agent first (shown on the left), with the task when it takes one.
      if (agentId) {
        const agent = agents?.find(item => item.id === agentId);
        const chosen = options.length ? { options } : {};
        try {
          const entry = await terminalStore.start({ ...base, agent: agentId, ...chosen, ...(agent?.takesTask ? { task } : {}) });
          panes.push(entry.id);
          notes.push(`started ${agent?.label ?? agentId}${agent?.takesTask ? ' with the task' : ''}`);
        } catch (startError) {
          // A task the shell can't carry safely is refused: start the agent bare.
          const reason = startError instanceof Error ? startError.message : String(startError);
          try {
            const entry = await terminalStore.start({ ...base, agent: agentId, ...chosen });
            panes.push(entry.id);
            notes.push(`started ${agent?.label ?? agentId} without the task (${reason}) · paste it in`);
          } catch (bareError) {
            notes.push(`${agent?.label ?? agentId} did not start: ${bareError instanceof Error ? bareError.message : String(bareError)}`);
          }
        }
      }
      // The project's setup command runs next to it.
      try {
        const setupCommand = (await coreApi.project(project)).settings.worktree?.setupCommand?.trim();
        if (setupCommand) {
          const entry = await terminalStore.start({ ...base, script: 'setup' });
          panes.push(entry.id);
          notes.push(`running ${setupCommand}`);
        }
      } catch (setupError) {
        notes.push(`setup did not start: ${setupError instanceof Error ? setupError.message : String(setupError)}`);
      }
      if (panes.length) terminalStore.selection.set(owner, panes);
    }
    return { created, notes };
  }, [agents, loadWorktrees, project]);

  /**
   * New agent from the dialog: one worktree, or one per agent when the task
   * goes to several (fan-out, to compare their work).
   */
  const createWorktree = useCallback(async (task: string, agentId: string, options: string[] = [], extra: Array<{ agent: string; options: string[] }> = []) => {
    const base = titleFromTask(task);
    if (!base) return;
    setCreating(true);
    setCreateError('');
    const runs = [{ agent: agentId, options }, ...extra];
    // The agent picked first is the one to preselect next time, not the extras.
    if (agentId) writeSetting(LAST_AGENT_KEY, agentId);
    const labelOf = (id: string) => agents?.find(item => item.id === id)?.label ?? (id || 'Terminal');
    const titles = fanOutTitles(base, runs.map(run => labelOf(run.agent)));
    const made: Array<{ created: WorktreeRecord; notes: string[] }> = [];
    const failures: string[] = [];
    // One after another: each makes a branch and a checkout in the same repository.
    for (const [index, run] of runs.entries()) {
      try {
        made.push(await startWorktree(task, titles[index], run.agent, run.options));
      } catch (err) {
        failures.push(`${labelOf(run.agent)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await loadWorktrees().catch(() => undefined);
    setCreating(false);
    if (!made.length) {
      // The form stays open with the task, so it can be fixed and sent again.
      setCreateError(failures.join(' · ') || 'Unable to create the worktree');
      return;
    }
    setNewAgentOpen(false);
    setPaneMode('terminal');
    setActiveTabId(made[0].created.id);
    onNotice(made.length > 1
      ? `Started ${made.length} agents on the same task: ${made.map(item => item.created.title).join(', ')}${failures.length ? ` · not started: ${failures.join('; ')}` : ''}`
      : [...made[0].notes, ...failures.map(failure => `not started: ${failure}`)].join(' · '));
  }, [agents, loadWorktrees, onNotice, startWorktree]);

  const liveAgentsIn = useCallback((worktreeId: string) => terminalEntries
    .filter(entry => entry.info.owner === `worktree:${worktreeId}` && entry.info.agent && !entry.ended)
    .map(entry => ({ id: entry.id, label: entry.info.label ?? entry.info.agent ?? 'agent' })), [terminalEntries]);

  /** Review notes for Alisa's own agent: a run in that worktree, shown in its chat pane. */
  const sendNotesToAlisa = useCallback((record: WorktreeRecord, prompt: string) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) { onNotice('Not connected to the backend yet'); return; }
    socket.send(JSON.stringify({ type: 'start_task', prompt, sessionId: sessionIdRef.current || sessionId, model, worktreeId: record.id, engine: record.engine, cliAgentId: record.cliAgentId }));
    setReviewingId(null);
    setActiveTabId(record.id);
    setPaneMode('chat');
    onNotice(`Sent the review notes to Alisa in ${record.title}`);
  }, [model, onNotice, sessionId]);

  const closeWorktree = useCallback(async (record: WorktreeRecord, deleteBranch: boolean) => {
    setCloseBusy(true);
    setCloseError('');
    try {
      // Its agents stop first, so nothing writes into the folder being removed.
      await terminalStore.closeOwner(`worktree:${record.id}`);
      const result = await postJson<{ removed: boolean; branchDeleted: boolean }>('/api/worktrees/remove', { id: record.id, deleteBranch });
      setClosingId(null);
      if (activeTabId === record.id) setActiveTabId('main');
      if (openFile?.tabId === record.id) setOpenFile(null);
      for (const key of [...fileEdits.current.keys()]) if (key.startsWith(`${record.id}|`)) fileEdits.current.delete(key);
      // Nothing to resume in a folder that is gone.
      const owner = `worktree:${record.id}`;
      terminalStore.dismissInterrupted(terminalStore.interrupted(candidate => candidate === owner).map(item => item.id));
      await loadWorktrees().catch(() => undefined);
      onNotice(`Closed ${record.title}: worktree removed, branch ${record.branch} ${result.branchDeleted ? 'deleted' : 'kept'}`);
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : 'Unable to remove the worktree');
    } finally {
      setCloseBusy(false);
    }
  }, [activeTabId, loadWorktrees, onNotice, openFile]);

  const reviewing = worktrees.find(record => record.id === reviewingId) ?? null;
  const closing = worktrees.find(record => record.id === closingId) ?? null;

  const canCreate = Boolean(repo?.available);
  const openNewAgent = canCreate ? () => { setCreateError(''); setNewAgentOpen(true); } : undefined;
  const newUnavailable = repo && !repo.available ? (repo.reason ?? 'Worktrees need a Git repository') : undefined;

  // Keyboard: Ctrl+Shift+letters, Ctrl+Tab and Ctrl+digits (see shortcuts.ts),
  // taken before the terminal sees them; every other key stays the agent's.
  const runShortcut = useCallback((action: ShortcutAction) => {
    if (action.type !== 'palette') setPaletteOpen(false);
    const tabIndex = tabs.findIndex(tab => tab.id === activeTab?.id);
    switch (action.type) {
      case 'palette': setPaletteOpen(value => !value); break;
      case 'help': setHelpOpen(true); break;
      case 'new-agent': if (openNewAgent) openNewAgent(); else if (newUnavailable) onNotice(newUnavailable); break;
      case 'next-tab': if (tabs.length) setActiveTabId(tabs[(tabIndex + 1) % tabs.length].id); break;
      case 'prev-tab': if (tabs.length) setActiveTabId(tabs[(tabIndex - 1 + tabs.length) % tabs.length].id); break;
      case 'tab': if (tabs[action.index]) setActiveTabId(tabs[action.index].id); break;
      case 'launcher': {
        setAgentsOpen(false);
        const target = onAlisa ? 'main' : activeTab?.id ?? 'main';
        setActiveTabId(target);
        setPaneMode('terminal');
        setOpenFile(current => current?.tabId === target ? null : current);
        setLauncherRequest(previous => ({ tabId: target, n: (previous?.n ?? 0) + 1 }));
        break;
      }
      case 'changes': if (activeWorktree) setReviewingId(activeWorktree.id); else onNotice('Changes are per worktree: open a worktree tab'); break;
      case 'explorer': if (!onAlisa) setExplorerOpen(value => !value); break;
      case 'search-files':
        if (onAlisa) setActiveTabId('main');
        setExplorerOpen(true);
        setSearchRequest(value => value + 1);
        break;
      case 'close-tab': if (activeWorktree) { setCloseError(''); setClosingId(activeWorktree.id); } break;
    }
  }, [tabs, activeTab, activeWorktree, onAlisa, openNewAgent, newUnavailable, onNotice]);

  // Files dragged from the file manager onto a terminal: their paths are typed
  // in (not sent), the way a terminal app pastes them, so an agent can read them.
  useEffect(() => {
    let marked: Element | null = null;
    const mark = (pane: Element | null) => {
      if (marked === pane) return;
      marked?.removeAttribute('data-drop-target');
      marked = pane;
      marked?.setAttribute('data-drop-target', 'true');
    };
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void onFileDrag({
      over: target => mark(target?.closest('[data-terminal-pane]') ?? null),
      leave: () => mark(null),
      drop: (paths, target) => {
        mark(null);
        const pane = target?.closest<HTMLElement>('[data-terminal-pane]');
        const sessionId = pane?.dataset.terminalPane;
        if (!sessionId) return;
        const text = terminalPathText(paths, /win/i.test(navigator.platform) || navigator.userAgent.includes('Windows'));
        if (text && terminalStore.paste(sessionId, `${text} `, false)) terminalStore.focus(sessionId);
      },
    }).then(stop => { if (disposed) stop(); else unlisten = stop; });
    return () => { disposed = true; unlisten?.(); mark(null); };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const action = shortcutFor(event);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      runShortcut(action);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [runShortcut]);

  const paletteItems = useMemo<PaletteEntry[]>(() => {
    const items: PaletteEntry[] = tabs.map((tab, index) => ({
      id: `tab:${tab.id}`,
      group: 'Tabs',
      label: tab.title,
      detail: tab.kind === 'alisa' ? "Alisa's chat" : tab.kind === 'main' ? 'project folder' : tab.record?.branch,
      keys: index < 9 ? `Ctrl+${index + 1}` : undefined,
      run: () => setActiveTabId(tab.id),
    }));
    for (const item of projects.filter(entry => !entry.active)) {
      items.push({ id: `project:${item.path}`, group: 'Projects', label: item.name, detail: item.path, run: () => openProject(item.path) });
    }
    items.push({ id: 'project:open', group: 'Projects', label: 'Open another folder…', run: () => openProject() });
    const action = (id: ShortcutAction['type'], label: string, run: () => void, detail?: string) => items.push({ id: `action:${id}:${label}`, group: 'Actions', label, detail, keys: shortcutKeys(id), run });
    if (openNewAgent) action('new-agent', 'New agent in its own worktree', openNewAgent);
    action('launcher', 'Start an agent or terminal in this tab', () => runShortcut({ type: 'launcher' }));
    if (activeWorktree) {
      action('changes', 'Changes: review, commit, merge', () => setReviewingId(activeWorktree.id), activeWorktree.branch);
      action('close-tab', 'Close this worktree', () => { setCloseError(''); setClosingId(activeWorktree.id); }, activeWorktree.branch);
    }
    action('search-files', 'Search in files', () => runShortcut({ type: 'search-files' }));
    action('explorer', explorerOpen ? 'Hide the file explorer' : 'Show the file explorer', () => runShortcut({ type: 'explorer' }));
    items.push({ id: 'action:super', group: 'Actions', label: 'Super Agent: plan, delegate, check, merge', run: () => setSuperAgentOpen(true) });
    items.push({ id: 'action:settings', group: 'Actions', label: 'Settings', run: onOpenSettings });
    action('help', 'Keyboard shortcuts', () => setHelpOpen(true));
    return items;
  }, [tabs, projects, openProject, openNewAgent, activeWorktree, explorerOpen, runShortcut, onOpenSettings]);

  function navigate(step: number) {
    let index = history.index + step;
    while (index >= 0 && index < history.ids.length) {
      if (tabs.some(tab => tab.id === history.ids[index])) return () => setHistory({ ...history, index });
      index += step;
    }
  }
  const launcher = () => runShortcut({ type: 'launcher' });
  return (
    <>
    <StudioBar toggle={onAlisa ? props.onToggleChats : () => setRailOpen(open => !open)}
      back={navigate(-1)} forward={navigate(1)}
      menus={{
        File: { 'Open project…': () => openProject(), 'New terminal or agent': launcher,
          ...(openNewAgent ? { 'New worktree…': openNewAgent } : {}), Settings: onOpenSettings },
        Edit: { Undo: () => document.execCommand('undo'), Redo: () => document.execCommand('redo'),
          Copy: () => document.execCommand('copy'), 'Select all': () => document.execCommand('selectAll') },
        View: { 'Command palette': () => setPaletteOpen(true), Agents: () => setAgentsOpen(open => !open),
          'Search files': () => runShortcut({ type: 'search-files' }), 'Super Agent': () => setSuperAgentOpen(true) },
        Help: { 'Keyboard shortcuts': () => setHelpOpen(true) },
      }} />
    <div className="flex min-h-0 flex-1 bg-[#0b0d12] text-slate-200" data-agent-workspace>
      {/* The Alisa tab has its own chats sidebar and project picker, so it gets the full width. */}
      <div className={onAlisa || !railOpen ? 'hidden' : 'flex shrink-0'} data-projects-rail>
        <ProjectsRail
          projects={projects}
          repo={repo}
          worktrees={worktrees}
          runs={projectRuns}
          activeTabId={activeTabId}
          loading={loading}
          onSelect={setActiveTabId}
          onRefresh={() => void reload()}
          onOpenProject={openProject}
          onOpenSettings={onOpenSettings}
          onNewAgent={openNewAgent}
        />
        <Splitter name="Projects" initial={264} />
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-10 shrink-0 items-stretch border-b border-white/[0.08] bg-[#0f131b]">
        <AgentTabBar
          tabs={tabs}
          activeTabId={activeTab?.id ?? activeTabId}
          onSelect={setActiveTabId}
          onNew={openNewAgent ?? launcher}
          newUnavailable={openNewAgent ? undefined : "New terminal or agent"}
          creating={creating}
          terminalStatus={terminalStatus}
          onClose={tabId => { setCloseError(''); setClosingId(tabId); }}
        />
          <button type="button" className="ml-auto flex shrink-0 items-center gap-1.5 border-l border-white/[0.08] px-3 text-[11px] text-slate-300 hover:bg-white/[0.06]" aria-expanded={agentsOpen} onClick={() => setAgentsOpen(open => !open)}>
            <Users size={15} /> Agents {agentRows.length > 0 && <span className="studio-count">{agentRows.length}</span>}
          </button>
        </div>
        <div className="relative flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">

        {/* Alisa's chat stays mounted on the other tabs, so a draft or a running answer survives. */}
        <div className={onAlisa ? 'flex min-h-0 flex-1 flex-col' : 'hidden'} data-alisa-tab>
          {alisaView}
        </div>

        {!onAlisa && <>
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-white/[0.08] bg-[#11151d] px-3">
          <FolderGit2 className="h-4 w-4 shrink-0 text-pink-300" />
          <span className="min-w-0 truncate text-xs font-semibold text-slate-100">
            {activeTab?.title ?? 'Workspace'}
          </span>
          {activeWorktree && (
            <span className="flex shrink-0 items-center gap-1 rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] text-slate-400">
              <GitBranch className="h-3 w-3" />
              {activeWorktree.branch}
            </span>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {activeWorktree && (
              <PullRequestChip
                key={activeWorktree.id}
                record={activeWorktree}
                agents={liveAgentsIn(activeWorktree.id)}
                onNotice={onNotice}
                onSendToAgent={(terminalSession, prompt) => {
                  if (!terminalStore.paste(terminalSession, prompt)) { onNotice('That agent is no longer running'); return; }
                  setPaneMode('terminal');
                  onNotice('Sent the failing checks to the agent');
                }}
              />
            )}
            {activeWorktree && (
              <button
                type="button"
                onClick={() => setReviewingId(activeWorktree.id)}
                className={'flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition ' + (activeWorktree.status.dirtyCount || activeWorktree.status.ahead
                  ? 'border-amber-300/30 bg-amber-300/10 text-amber-100 hover:bg-amber-300/15'
                  : 'border-white/10 text-slate-300 hover:bg-white/[0.06]')}
                title="Review the diff, leave notes for the agent, commit, merge (Ctrl+Shift+D)"
                data-open-changes
              >
                <GitCompare className="h-3 w-3" /> Changes
                {activeWorktree.status.dirtyCount > 0 && <span className="rounded bg-amber-300/20 px-1 text-[9px]">{activeWorktree.status.dirtyCount}</span>}
                {activeWorktree.status.ahead > 0 && <span className="rounded bg-sky-300/20 px-1 text-[9px] text-sky-100" title="Commits not merged yet">↑{activeWorktree.status.ahead}</span>}
              </button>
            )}
            <button
              type="button"
              onClick={() => setSuperAgentOpen(true)}
              className="flex shrink-0 items-center gap-1.5 rounded-lg border border-white/10 px-2 py-1 text-[11px] text-slate-300 hover:bg-white/[0.06]"
              title="Super Agent — plans the work, delegates it to other agents, runs the checks, merges what passes"
            >
              <Cpu className="h-3 w-3 text-pink-300" /> Super Agent
            </button>
            <div className="flex shrink-0 overflow-hidden rounded-lg border border-white/10">
              <button
                type="button"
                onClick={() => setPaneMode('terminal')}
                className={'flex items-center gap-1 px-2 py-1 text-[11px] transition ' + (paneMode === 'terminal' ? 'bg-white/[0.10] text-white' : 'text-slate-500 hover:text-slate-300')}
                title="Terminals: Claude Code, Codex… and shells"
              >
                <TerminalIcon className="h-3 w-3" /> Terminal
              </button>
              <button
                type="button"
                onClick={() => setPaneMode('chat')}
                className={'flex items-center gap-1 px-2 py-1 text-[11px] transition ' + (paneMode === 'chat' ? 'bg-white/[0.10] text-white' : 'text-slate-500 hover:text-slate-300')}
                title="Alisa's own agent for this tab"
              >
                <Bot className="h-3 w-3" /> Alisa agent
              </button>
            </div>
            <button type="button" onClick={() => setExplorerOpen(value => !value)} aria-pressed={explorerOpen} className={'rounded-lg border p-1.5 transition ' + (explorerOpen ? 'border-white/15 bg-white/[0.08] text-white' : 'border-white/10 text-slate-500')} title="Toggle file explorer">
              <Search className="h-3.5 w-3.5" />
            </button>
            <button type="button" onClick={onOpenSettings} className="rounded-lg p-1.5 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200" title="Settings">
              <Settings2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </header>

        {error && (
          <div className="shrink-0 border-b border-rose-300/20 bg-rose-300/10 px-3 py-1.5 text-[11px] text-rose-200">{error}</div>
        )}

        <div className="flex min-h-0 flex-1">
          <section className="relative flex min-w-0 flex-1 flex-col">
            {/* A file over the terminals; they keep running underneath. */}
            {viewedFile && (
              <FileViewer
                key={editKey}
                worktreeId={activeWorktree?.id}
                rootPath={activeWorktree?.path || project}
                path={viewedFile.path}
                line={viewedFile.line}
                status={viewedFile.status}
                onClose={() => { fileEdits.current.delete(editKey); setOpenFile(null); }}
                onNotice={onNotice}
                onSaved={() => { setFilesVersion(value => value + 1); void loadWorktrees().catch(() => undefined); }}
                restoredEdit={fileEdits.current.get(editKey)}
                onEditChange={onEditChange}
              />
            )}
            {loading && (
              <div className="flex items-center justify-center gap-2 py-16 text-[11px] text-slate-600">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading workspace
              </div>
            )}
            {!loading && activeTab && paneMode === 'terminal' && project && (
              <AgentTerminalPane
                key={`${project}|${activeTab.id}`}
                worktreeId={activeTab.kind === 'worktree' ? activeTab.id : undefined}
                project={project}
                cwdLabel={activeWorktree?.path || repo?.repoRoot || project}
                run={activeTab.run}
                task={activeWorktree?.prompt}
                agents={agents}
                onAgentsChange={setAgents}
                onNewAgent={openNewAgent}
                onOpenAlisa={() => setActiveTabId(ALISA_TAB)}
                launcherRequest={launcherRequest?.tabId === activeTab.id ? launcherRequest.n : undefined}
                onLauncherRequestDone={clearLauncherRequest}
                focusRequest={terminalFocus?.tabId === activeTab.id ? terminalFocus.id : undefined}
                onFocusRequestDone={clearTerminalFocus}
              />
            )}
            {!loading && activeTab && paneMode === 'chat' && (
              <AgentChatPane
                model={model}
                onCommand={id => {
                  switch (id) {
                    case 'tasks':
                    case 'agents': setAgentsOpen(true); break;
                    case 'super': setSuperAgentOpen(true); break;
                    case 'launch': launcher(); break;
                    case 'memory': openFileAt({ tabId: activeTab.id, path: 'AGENTS.md' }); break;
                    case 'files': setExplorerOpen(true); break;
                    case 'search': runShortcut({ type: 'search-files' }); break;
                    case 'settings': onOpenSettings(); break;
                    case 'terminal': setPaneMode('terminal'); break;
                    case 'diff':
                      if (activeWorktree) setReviewingId(activeWorktree.id);
                      else { setExplorerOpen(true); onNotice('Select a changed file in Explorer to review it.'); }
                      break;
                  }
                }}
                key={`${project}|${activeTab.id}`}
                workspace={project}
                worktreeId={activeTab.kind === 'worktree' ? activeTab.id : undefined}
                title={activeTab.title}
                record={activeTab.record}
                run={activeTab.run ?? (activeTab.kind === 'main' ? projectRuns.find(run => !run.worktreeId && !run.coordinator) : undefined)}
                yoloMode={yoloMode}
                yoloSaving={yoloSaving}
                onToggleYolo={onToggleYolo}
                onNotice={onNotice}
                onChanged={refreshWorktrees}
              />
            )}
          </section>

          {explorerOpen && <Splitter name="Explorer" initial={300} right />}
          {explorerOpen && (
            <WorktreeExplorer
              key={activeTab?.id}
              worktreeId={activeWorktree?.id}
              rootLabel={activeTab?.title ?? 'workspace'}
              rootPath={activeWorktree?.path || project}
              branch={activeWorktree?.branch ?? repo?.baseRef ?? ''}
              changedCount={activeWorktree?.status.dirtyCount ?? 0}
              onOpenFile={(path, line, status) => openFileAt({ tabId: activeTab?.id ?? '', path, line, status })}
              onNotice={onNotice}
              refreshKey={filesVersion}
              searchRequest={searchRequest}
            />
          )}
        </div>

        <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-white/[0.08] bg-[#0f131b] px-3 text-[10px] text-slate-500">
          <span className="flex items-center gap-1 text-slate-400">
            <GitBranch className="h-3 w-3" />
            {activeWorktree?.branch ?? repo?.baseRef ?? 'no branch'}
          </span>
          {activeWorktree
            ? <button type="button" onClick={() => setReviewingId(activeWorktree.id)} className="hover:text-slate-200" title="Open the changes">{activeWorktree.status.dirtyCount} changed</button>
            : <span>main checkout</span>}
          {activeWorktree && <span>+{activeWorktree.status.ahead} / −{activeWorktree.status.behind}</span>}
          <span className="hidden sm:inline">{projectRuns.length}/{capacity} backend slots</span>
          <span className="ml-auto flex items-center gap-1">
            <RefreshCcw className="h-3 w-3" />
            {repo?.repoRoot ? 'git worktree' : 'not a repository'}
          </span>
        </footer>
        </>}
        </div>
        {agentsOpen && <AgentsPanel onLaunch={launcher} rows={agentRows} onClose={() => setAgentsOpen(false)} onCoordinator={() => setSuperAgentOpen(true)} />}
        </div>
      </div>

      {newAgentOpen && (
        <NewAgentDialog
          agents={agents}
          lastAgent={readSetting(LAST_AGENT_KEY)}
          creating={creating}
          unavailable={newUnavailable}
          failure={createError}
          onCreate={(task, agentId, options, extra) => void createWorktree(task, agentId, options, extra)}
          onClose={() => setNewAgentOpen(false)}
        />
      )}

      {reviewing && (
        <WorktreeReviewModal
          key={reviewing.id}
          record={reviewing}
          sessionId={sessionIdRef.current || sessionId}
          onClose={() => { setReviewingId(null); setFilesVersion(value => value + 1); void loadWorktrees().catch(() => undefined); }}
          onMerged={() => { setFilesVersion(value => value + 1); void loadWorktrees().catch(() => undefined); }}
          onSendNotes={sendNotesToAlisa}
          terminalAgents={liveAgentsIn(reviewing.id)}
          onSendNotesToTerminal={(terminalSession, prompt) => {
            if (!terminalStore.paste(terminalSession, prompt)) { onNotice('That agent is no longer running'); return; }
            setReviewingId(null);
            setActiveTabId(reviewing.id);
            setPaneMode('terminal');
            onNotice('Notes sent to the agent in its terminal');
          }}
        />
      )}

      {closing && (
        <CloseWorktreeDialog
          key={closing.id}
          record={closing}
          terminalAgents={liveAgentsIn(closing.id).map(agent => agent.label)}
          alisaRunning={projectRuns.some(run => run.worktreeId === closing.id)}
          busy={closeBusy}
          error={closeError}
          onConfirm={deleteBranch => void closeWorktree(closing, deleteBranch)}
          onReview={() => { setClosingId(null); setReviewingId(closing.id); }}
          onCancel={() => setClosingId(null)}
        />
      )}

      {paletteOpen && <CommandPalette items={paletteItems} onClose={() => setPaletteOpen(false)} />}
      {helpOpen && <ShortcutsHelp onClose={closeHelp} />}

      {superAgentOpen && (
        <SuperAgentView
          key={project}
          workspace={project}
          sessionId={sessionId}
          model={model}
          yoloMode={yoloMode}
          onNotice={onNotice}
          onClose={() => setSuperAgentOpen(false)}
        />
      )}
    </div>
    </>
  );
}
