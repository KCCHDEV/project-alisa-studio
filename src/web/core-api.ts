import { isTauriEnvironment } from './desktop';

/**
 * Typed calls into the Rust core (`src-tauri/crates/alisa-core`) through Tauri
 * `invoke`. Unlike `desktopAPI`, these throw on failure so the UI can show the
 * real reason.
 */

export type BridgeMode = 'translate' | 'direct';
export type RuntimeKind = 'local' | 'docker' | 'podman' | 'wsl';

export interface ClaudeCodeSettings {
  enabled: boolean;
  mode: BridgeMode;
  providerId: string;
  model: string;
  smallModel: string;
  disableNonessentialTraffic: boolean;
}

export interface RuntimeSettings {
  kind: RuntimeKind;
  image: string;
  network: boolean;
  memory: string;
  cpus: string;
  wslDistro: string;
  agentCommands: boolean;
}

/** What every new agent worktree of a project gets (alisa-core `worktree_setup.rs`). */
export interface WorktreeSetup {
  /** Paths relative to the project; `*`/`?` only in the file name (`.env`, `config/*.local.json`). */
  copyFiles: string[];
  /** Typed into a terminal of a new worktree, e.g. `bun install`. */
  setupCommand: string;
  /** The worktree's dev server; gets a free `PORT` from `runPort` upwards. */
  runCommand: string;
  runPort: number;
}

export interface ProjectSettings {
  path: string;
  claudeCode: ClaudeCodeSettings;
  runtime: RuntimeSettings;
  worktree: WorktreeSetup;
  updatedAt: number;
}

export interface UsageTotals {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  /** Sum over the requests. */
  latencyMs: number;
}

export interface UsageTurn {
  at: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  /** 200, an error status, or 499 when Claude Code stopped the turn. */
  status: number;
  streamed: boolean;
  /** The provider sent no counts; these are estimates. */
  estimated: boolean;
  error?: string | null;
}

/** Token usage of this project's Claude Code turns through the bridge. */
export interface UsageView {
  today: UsageTotals;
  last7Days: UsageTotals;
  last30Days: UsageTotals;
  byModel: (UsageTotals & { model: string })[];
  daily: (UsageTotals & { day: string })[];
  recent: UsageTurn[];
}

export interface ProviderSummary {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  active: boolean;
}

export interface ProjectView {
  settings: ProjectSettings;
  providers: ProviderSummary[];
  providerError?: string | null;
  effectiveModel: string;
  effectiveSmallModel: string;
  effectiveProvider?: string | null;
  claudeCodeError?: string | null;
  envPreview: Record<string, string>;
  sandboxName: string;
  devcontainerImage?: string | null;
}

export interface BridgeStats {
  requests: number;
  streamed: number;
  errors: number;
  lastModel?: string | null;
  lastProvider?: string | null;
  lastError?: string | null;
  lastRequestAt?: number | null;
}

export interface CoreStatus {
  version: string;
  configDir: string;
  bridgeRunning: boolean;
  bridgeUrl?: string | null;
  bridgeError?: string | null;
  stats: BridgeStats;
  routedProjects: number;
  handoffFile: string;
}

export interface PingResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  reply: string;
  error?: string | null;
}

export interface EngineInfo {
  name: string;
  installed: boolean;
  clientVersion?: string | null;
  serverVersion?: string | null;
  daemonRunning: boolean;
  error?: string | null;
}

export interface WslDistro {
  name: string;
  state: string;
  version: number;
  isDefault: boolean;
}

export interface RuntimeReport {
  platform: string;
  docker: EngineInfo;
  podman: EngineInfo;
  wsl: { supported: boolean; installed: boolean; distros: WslDistro[]; error?: string | null };
}

export interface SandboxStatus {
  engine: string;
  name: string;
  exists: boolean;
  running: boolean;
  image?: string | null;
  error?: string | null;
}

/** Public summary served by the Bun backend at `/api/integrations`. */
export interface IntegrationSummary {
  coreRunning: boolean;
  bridgeUrl: string | null;
  bridgeError: string | null;
  claudeCode: { routed: boolean; mode: BridgeMode; model: string; smallModel: string } | null;
  claudeCodeError: string | null;
  runtime: { kind: RuntimeKind; engine?: string | null; container?: string | null; distro?: string | null; agentCommands: boolean };
  /** Plugins agents load in this project; `alwaysOn` ones come with Alisa. */
  plugins?: { name: string; runsCode: boolean; alwaysOn?: boolean }[];
  /** One gateway for every agent, when on. */
  agents?: { provider: string; model: string; error: string | null; claude: boolean; codex: boolean; opencode: boolean } | null;
}

// -- Skill and plugin store (alisa-core plugins.rs) ---------------------------

export interface PluginContents {
  skills: string[];
  commands: string[];
  agents: string[];
  outputStyles: string[];
  /** These four run code as soon as Claude Code loads the plugin. */
  hooks: string[];
  mcpServers: string[];
  lspServers: string[];
  otherCode: string[];
  /** Scripts a skill may ask the agent to run (the agent asks first). */
  scripts: string[];
  files: number;
  bytes: number;
}

export interface InstalledPlugin {
  name: string;
  description: string;
  version?: string | null;
  source: string;
  url?: string | null;
  reference?: string | null;
  subdir?: string | null;
  commit?: string | null;
  digest: string;
  format: 'claude' | 'codex' | 'skills';
  contents: PluginContents;
  installedAt: number;
  warnings: string[];
}

export interface PluginView extends InstalledPlugin {
  dir: string;
  enabled: boolean;
  /** Enabled, runs code, and its content changed since it was approved. */
  needsApproval: boolean;
  /** Changed on disk in a way that needs review (see `loadable` in plugins.rs); not loaded until reinstalled. */
  changedOnDisk: boolean;
  /** Comes with Alisa and is on in every project; cannot be turned off or removed. */
  bundled?: boolean;
}

export interface PluginSuggestion {
  name: string;
  title: string;
  description: string;
  source: string;
  tags: string[];
  runsCode: boolean;
  note?: string | null;
  installed: boolean;
  installedName?: string | null;
  enabled: boolean;
  reasons: string[];
}

/** A plugin that comes with Alisa and is on in every project (alisa-core `plugins::bundled`). */
export interface BundledPluginStatus {
  name: string;
  title: string;
  description: string;
  /** `owner/repo@<commit>`: the reviewed commit. */
  source: string;
  alwaysSkill: string;
  license: string;
  homepage: string;
  installed: boolean;
  /** Installed with unchanged files, so agents load it. */
  ready: boolean;
  installing: boolean;
  error?: string | null;
}

export interface PluginsView {
  storeDir: string;
  gitAvailable: boolean;
  plugins: PluginView[];
  suggestions: PluginSuggestion[];
  stack: Record<string, string>;
  bundled: BundledPluginStatus[];
}

/** One gateway for Claude Code, Codex and OpenCode started by Alisa (alisa-core `AgentRouting`). */
export interface AgentRouting {
  enabled: boolean;
  /** Empty: Alisa's active provider. */
  providerId: string;
  /** Empty: the provider's model. */
  model: string;
  smallModel: string;
  claudeMode: BridgeMode;
  claude: boolean;
  codex: boolean;
  opencode: boolean;
}

export interface AgentsView {
  routing: AgentRouting;
  provider?: string | null;
  baseUrl?: string | null;
  model?: string | null;
  hasKey: boolean;
  error?: string | null;
}

export function pluginRunsCode(contents: PluginContents) {
  return contents.hooks.length + contents.mcpServers.length + contents.lspServers.length + contents.otherCode.length > 0;
}

export interface TerminalSessionInfo {
  id: string;
  kind: 'local' | 'exec' | 'ssh';
  /** Which part of the UI opened it: `studio` or `worktree:<id>`. */
  owner: string;
  startedAt: number;
  label?: string | null;
  cwd?: string | null;
  host?: string | null;
  username?: string | null;
  port?: number | null;
  project?: string | null;
  claudeRouted: boolean;
  /** The shell prints typed lines itself; the UI should not echo them again. */
  echoesInput: boolean;
  /** A real terminal: render with xterm.js and send raw keystrokes. */
  pty: boolean;
  /** The coding agent this tab was opened for (`claude`, `codex`…). */
  agent?: string | null;
  /** The project script this tab runs: `setup` or `run`. */
  script?: 'setup' | 'run' | null;
  /** The agent this tab installs (its vendor's command). */
  install?: string | null;
}

/** What a PTY session is doing: busy, quiet, or waiting on the user. */
export type TerminalStatus = 'working' | 'idle' | 'attention';

export interface TerminalSnapshot extends TerminalSessionInfo {
  /** Recent output, so a reloaded UI can show what the shell printed. */
  output: string;
  status?: TerminalStatus | null;
  /** `seq` of the last output chunk in `output`; later events have higher ones. */
  seq: number;
}

export type TerminalEvent =
  | ({ type: 'terminal_started' } & TerminalSessionInfo)
  | { type: 'terminal_output'; sessionId: string; data: string; stream: 'stdout' | 'stderr'; seq: number }
  | { type: 'terminal_exit'; sessionId: string; code: number | null; signal: string | null; reason?: string | null }
  | { type: 'terminal_error'; sessionId: string; message: string }
  | { type: 'terminal_status'; sessionId: string; status: TerminalStatus; agent?: string | null };

export interface TerminalRequest {
  project: string;
  target: 'local' | 'sandbox' | 'ssh';
  /** Local shells: the project, a folder in it, or one of its git worktrees. */
  workdir?: string;
  owner?: string;
  host?: string;
  username?: string;
  port?: number;
  identityFile?: string;
  remoteCwd?: string;
  /** Open a real terminal of this size instead of a plain-text one. */
  pty?: boolean;
  cols?: number;
  rows?: number;
  /** Start this agent in the shell (implies `pty`, never idles out). */
  agent?: string;
  /** The agent's first message (only for agents with `takesTask`). */
  task?: string;
  /** Launch option ids of that agent (`TerminalAgent.options`); the core maps them to flags. */
  options?: string[];
  /** Run the project's setup or run command (Settings → Worktrees). */
  script?: 'setup' | 'run';
  /** Install this agent with the command the core has for it (`TerminalAgent.install`). */
  install?: string;
  /** Keep the session however long it sits idle. */
  persistent?: boolean;
}

/** A launch option of an agent: a permission mode, or a session choice. */
export interface AgentOption {
  id: string;
  /** At most one option of a group: e.g. one permission `mode`. */
  group: string;
  label: string;
  hint: string;
  /** The flags it adds, shown so it is clear what runs. */
  args: string[];
  /** Lets the agent act without asking. */
  danger: boolean;
}

export interface TerminalAgent {
  id: string;
  label: string;
  vendor?: string;
  command: string;
  docs?: string;
  installed: boolean;
  /** Starts with a first message given on its command line. */
  takesTask?: boolean;
  /** The command Install runs on this system, when the vendor gives one. */
  install?: string | null;
  /** The program that command needs and this computer lacks (`npm`, `uv`…). */
  installMissing?: string | null;
  options?: AgentOption[];
}

/**
 * Remove terminal queries from replayed output. Written into xterm.js again
 * they would make it answer (cursor position, device attributes) as if the
 * user had typed the reply.
 */
export function withoutTerminalQueries(text: string): string {
  return text.replace(/\x1b\[\??[0-9;]*n|\x1b\[[>=]?[0-9;]*c|\x1b\][0-9]+;\?(?:\x07|\x1b\\)/g, '');
}

export const coreAvailable = () => isTauriEnvironment();

/**
 * Subscribe to terminal events from the Rust core. Events for one session
 * arrive in order: started, output…, then exit or error.
 */
export async function onTerminalEvent(handler: (event: TerminalEvent) => void): Promise<() => void> {
  if (!coreAvailable()) return () => undefined;
  const { listen } = await import('@tauri-apps/api/event');
  return listen<TerminalEvent>('alisa://terminal', event => handler(event.payload));
}

/** Terminal output is shown as plain text; drop colour and cursor escape codes. */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, '');
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!coreAvailable()) throw new Error('This feature runs in the Alisa desktop app (Rust core).');
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw new Error(typeof error === 'string' ? error : error instanceof Error ? error.message : 'The Rust core rejected the request');
  }
}

export const coreApi = {
  status: () => call<CoreStatus>('core_status'),
  project: (project: string) => call<ProjectView>('integrations_get', { project }),
  saveProject: (settings: ProjectSettings) => call<ProjectView>('integrations_save', { settings }),
  ping: (project: string) => call<PingResult>('bridge_ping', { project }),
  detectRuntimes: () => call<RuntimeReport>('runtime_detect'),
  sandbox: (project: string, action: 'status' | 'start' | 'stop' | 'remove') => call<SandboxStatus>('sandbox_action', { project, action }),
  launchClaudeCode: (project: string) => call<string>('launch_claude_code', { project }),
  terminalStart: (request: TerminalRequest) => call<TerminalSessionInfo>('terminal_start', { request }),
  terminalInput: (sessionId: string, data: string) => call<void>('terminal_input', { sessionId, data }),
  terminalResize: (sessionId: string, cols: number, rows: number) => call<void>('terminal_resize', { sessionId, cols, rows }),
  terminalStop: (sessionId: string, reason?: string) => call<boolean>('terminal_stop', { sessionId, reason: reason ?? null }),
  terminalList: () => call<TerminalSnapshot[]>('terminal_list'),
  terminalAgents: () => call<TerminalAgent[]>('terminal_agents'),
  plugins: (project: string) => call<PluginsView>('plugins_list', { project }),
  pluginInstall: (source: string) => call<InstalledPlugin>('plugins_install', { source }),
  pluginUpdate: (name: string) => call<InstalledPlugin>('plugins_update', { name }),
  pluginRemove: (name: string) => call<void>('plugins_remove', { name }),
  /** `allowCode` is the user's confirmation that hooks or servers may run. */
  pluginEnable: (project: string, name: string, enabled: boolean, allowCode = false) => call<PluginsView>('plugins_enable', { project, name, enabled, allowCode }),
  pluginReadFile: (name: string, path: string) => call<string>('plugins_read_file', { name, path }),
  /** Install the plugins that come with Alisa again (after a failed try). */
  pluginInstallBundled: (project: string) => call<PluginsView>('plugins_install_bundled', { project }),
  agentsRouting: () => call<AgentsView>('agents_routing_get'),
  saveAgentsRouting: (routing: AgentRouting) => call<AgentsView>('agents_routing_save', { routing }),
  /** Days follow this machine's time zone. */
  usage: (project: string) => call<UsageView>('usage_get', { project, utcOffsetMinutes: -new Date().getTimezoneOffset() }),
  usageClear: (project: string) => call<void>('usage_clear', { project }),
};
