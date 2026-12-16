import { discoverSkills } from '../core/skills';
import { ScheduleStore } from './schedules';
import { gitOverview, listPullRequests, getFileDiff, discardFileChanges } from './git';
import { FileConflictError, MAX_VIEW_BYTES, readCheckoutFile, readCheckoutImage, searchCheckout, writeCheckoutFile } from './checkout-files';
import { baseBranch, createPullRequest, draftPullRequest, failingChecksPrompt, pullRequestStatus, safeExternalUrl, type PullRequestStatus } from './pull-requests';

/** `gh pr view` is slow and rate-limited: each worktree's answer is kept a little while. */
const PR_STATUS_TTL_MS = 20_000;
const prStatusCache = new Map<string, { at: number; status: PullRequestStatus }>();
import { z } from 'zod';
import { SessionStore, type SavedRun } from './sessions';
import { resolveWorkspacePath } from '../core/workspace';
import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { Agent } from '../core/agent.ts';
import { SwarmRunner } from '../core/swarm.ts';
import { TaskSupervisor } from '../core/supervisor.ts';
import { LLMClient, resetModelFallbacks, type LLMConfig } from '../llm/client.ts';
import type { AgentEvent, AgentMode, AgentStatus, Goal, SwarmAgent } from '../core/types.ts';
import { getTxManager, writeFileTool } from '../tools/file-ops.ts';
import { terminalTool } from '../tools/terminal.ts';
import { AtomicJsonStore } from './config-store.ts';
import { detectCapabilities } from '../core/capabilities.ts';
import { OrchestratorRegistry, type RunStatus } from './orchestrator.ts';
import { WorktreeRegistry } from './worktrees.ts';
import { abortWorktreeUpdate, commitWorktree, conflictedFiles, currentBranch, isWorktreeClean, mergeBranch, mergeInProgress, previewMerge, runGit, updateWorktreeFromBase, worktreeFileDiffs } from './worktree-git.ts';
import { CliAgentRunner } from './cli-agent-sessions.ts';
import { detectCliAgents, requireCliAgent } from '../core/cli-agents.ts';
import { AnnotationStore, formatAnnotationsForAgent } from './annotations.ts';
import { CoordinatorService } from './coordinator-service.ts';
import { runSuperAgent } from '../core/super-agent.ts';
import { IntegrationsReader, routedOpenCodeModel, runtimeExecPlan } from './integrations.ts';
import { projectCommands } from './project-commands.ts';
import { quotaDetails, fetchQuota } from './omni-quota.ts';
import { checkProvider, detectOmniRoute, migrateOmniRoutePreset, OMNIROUTE_DEFAULT_URL, testTarget } from './provider-check.ts';

const PORT = Number(process.env.PORT || 3101);
const RUNTIME_DIR = process.env.ALISA_CONFIG_DIR || process.cwd();
export interface ProviderProfile {
  id: string;
  name: string;
  baseURL: string;
  apiKey: string;
  model: string;
  isPreset?: boolean;
  /** Tried in order when the chosen model keeps failing (quota, rate limit, provider error). */
  fallbackModels?: string[];
}

const MAX_FALLBACK_MODELS = 6;

/** Model ids for a fallback list: trimmed, unique, not the main model. */
function cleanFallbackModels(value: unknown, mainModel: string): string[] {
  if (!Array.isArray(value)) throw new Error('Fallback models must be a list');
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('Fallback models must be text');
    const id = item.trim();
    if (!id || id === mainModel || list.includes(id)) continue;
    if (id.length > 240 || /[\u0000-\u001f]/.test(id)) throw new Error(`Not a model id: ${id.slice(0, 40)}`);
    list.push(id);
  }
  if (list.length > MAX_FALLBACK_MODELS) throw new Error(`At most ${MAX_FALLBACK_MODELS} fallback models`);
  return list;
}

interface AppConfig extends LLMConfig {
  workspaceDir: string;
  recentWorkspaces: string[];
  activeProviderId: string;
  providers: ProviderProfile[];
  yoloMode: boolean;
}

interface ProviderModel {
  id: string;
  name?: string;
  ownedBy?: string;
  created?: number;
  contextWindow?: number;
}

interface ProviderModelCacheEntry {
  baseURL: string;
  apiKey: string;
  fetchedAt: number;
  models: ProviderModel[];
}

const providerModelCache = new Map<string, ProviderModelCacheEntry>();
const PROVIDER_MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

function normalizeProviderModels(payload: unknown): ProviderModel[] {
  const root = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
  const nestedData = root?.data && typeof root.data === 'object' && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : null;
  const records = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.data)
      ? root.data
      : Array.isArray(root?.models)
        ? root.models
        : Array.isArray(nestedData?.models)
          ? nestedData.models
          : [];

  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const record of records) {
    const value = typeof record === 'string'
      ? { id: record }
      : record && typeof record === 'object'
        ? record as Record<string, unknown>
        : null;
    if (!value) continue;
    const rawId = value.id ?? value.model ?? value.name;
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const model: ProviderModel = { id };
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    const ownedBy = typeof value.owned_by === 'string'
      ? value.owned_by.trim()
      : typeof value.ownedBy === 'string'
        ? value.ownedBy.trim()
        : '';
    if (name && name !== id) model.name = name;
    if (ownedBy) model.ownedBy = ownedBy;
    if (typeof value.created === 'number') model.created = value.created;
    const rawContextWindow = value.context_length ?? value.contextWindow ?? value.context_window ?? value.max_context_length ?? value.max_input_tokens;
    if (typeof rawContextWindow === 'number' && Number.isFinite(rawContextWindow) && rawContextWindow > 0) {
      model.contextWindow = Math.round(rawContextWindow);
    }
    models.push(model);
  }
  return models;
}

const DEFAULT_CONTEXT_WINDOW = 128_000;

function contextWindowForModel(providerId: string, modelId: string) {
  const models = providerModelCache.get(providerId)?.models || [];
  const exact = models.find(model => model.id === modelId);
  return exact?.contextWindow || DEFAULT_CONTEXT_WINDOW;
}

function invalidateProviderModels(providerId?: string) {
  if (providerId) providerModelCache.delete(providerId);
  else providerModelCache.clear();
}

async function discoverProviderModels(provider: ProviderProfile, force = false) {
  const baseURL = provider.baseURL.replace(/\/+$/, '');
  const cached = providerModelCache.get(provider.id);
  if (!force && cached && cached.baseURL === baseURL && cached.apiKey === provider.apiKey && Date.now() - cached.fetchedAt < PROVIDER_MODEL_CACHE_TTL_MS) {
    return { ...cached, cached: true };
  }

  const headers = provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : undefined;
  const response = await fetch(`${baseURL}/models`, {
    headers,
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) {
    throw new Error(`Provider returned HTTP ${response.status}. Check the URL and API key.`);
  }
  const models = normalizeProviderModels(await response.json() as unknown);
  const entry: ProviderModelCacheEntry = { baseURL, apiKey: provider.apiKey, fetchedAt: Date.now(), models };
  providerModelCache.set(provider.id, entry);
  return { ...entry, cached: false };
}

const CONFIG_FILE = path.join(RUNTIME_DIR, '.alisa-config.json');
const LEGACY_CONFIG_FILE = path.join(RUNTIME_DIR, '.ichigo-config.json');
const ALISA_SESSIONS_DIR = path.join(RUNTIME_DIR, '.alisa-sessions');
const migrationConfigSources = process.env.ALISA_CONFIG_MIGRATION_SOURCE
  ? [path.resolve(process.env.ALISA_CONFIG_MIGRATION_SOURCE)]
  : [];
const configStore = new AtomicJsonStore<AppConfig>(CONFIG_FILE, {
  backupCount: 3,
  legacyPaths: [LEGACY_CONFIG_FILE, ...migrationConfigSources],
});

if (!fs.existsSync(RUNTIME_DIR)) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
}
try { fs.chmodSync(RUNTIME_DIR, 0o700); } catch { /* Best Effort on Windows. */ }
if (!fs.existsSync(ALISA_SESSIONS_DIR)) {
  fs.mkdirSync(ALISA_SESSIONS_DIR, { recursive: true });
}
try { fs.chmodSync(ALISA_SESSIONS_DIR, 0o700); } catch { /* Best Effort on Windows. */ }

// Helper to load Hermes OmniRoute config if available
function loadHermesConfig() {
  try {
    const userHome = process.env.USERPROFILE || process.env.HOME || process.cwd();
    const candidates = process.platform === 'win32'
      ? [path.join(userHome, 'AppData', 'Local', 'hermes', 'config.yaml')]
      : [path.join(userHome, '.config', 'hermes', 'config.yaml'), path.join(userHome, '.local', 'share', 'hermes', 'config.yaml')];
    const hermesCfgPath = candidates.find(candidate => fs.existsSync(candidate));
    if (hermesCfgPath) {
      const content = fs.readFileSync(hermesCfgPath, 'utf-8');
      const baseUrlMatch = content.match(/(?:base_url|baseURL):\s*([^\s\r\n]+)/);
      const apiKeyMatch = content.match(/(?:api_key|apiKey):\s*([^\s\r\n]+)/);
      const defaultModelMatch = content.match(/(?:default|model):\s*([^\s\r\n]+)/);
      return {
        baseURL: baseUrlMatch?.[1]?.replace(/^['"]|['"]$/g, ''),
        apiKey: apiKeyMatch?.[1]?.replace(/^['"]|['"]$/g, ''),
        model: defaultModelMatch?.[1]?.replace(/^['"]|['"]$/g, ''),
      };
    }
  } catch (err) {
    console.error('Failed reading Hermes config:', err);
  }
  return null;
}

const hermesFallback = loadHermesConfig();

const DEFAULT_PROVIDERS: ProviderProfile[] = [
  {
    id: 'omniroute',
    name: 'OmniRoute',
    // OmniRoute's own default (docs/reference/CLI-TOOLS.md).
    baseURL: hermesFallback?.baseURL || process.env.OMNIROUTE_BASE_URL || OMNIROUTE_DEFAULT_URL,
    apiKey: hermesFallback?.apiKey || process.env.OMNIROUTE_API_KEY || '',
    model: hermesFallback?.model || 'auto/best-coding',
    isPreset: true,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    model: 'deepseek/deepseek-chat',
    isPreset: true,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    isPreset: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    apiKey: process.env.OPENAI_API_KEY || '',
    model: 'gpt-4o-mini',
    isPreset: true,
  },
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    baseURL: 'http://127.0.0.1:11434/v1',
    apiKey: 'ollama',
    model: 'qwen2.5-coder:latest',
    isPreset: true,
  },
];

const isTestEnv = typeof process !== 'undefined' && (Boolean(process.env?.NODE_ENV === 'test') || Boolean(process.env?.BUN_TEST));

let currentConfig: AppConfig = {
  apiKey: DEFAULT_PROVIDERS[0].apiKey,
  baseURL: DEFAULT_PROVIDERS[0].baseURL,
  model: DEFAULT_PROVIDERS[0].model,
  workspaceDir: process.cwd(),
  recentWorkspaces: [process.cwd()],
  activeProviderId: DEFAULT_PROVIDERS[0].id,
  providers: DEFAULT_PROVIDERS,
  yoloMode: false,
  maxRetries: isTestEnv ? 1 : 100,
};

function cloneConfig(config: AppConfig = currentConfig): AppConfig {
  return {
    ...config,
    recentWorkspaces: [...(config.recentWorkspaces || [])],
    providers: (config.providers || []).map(provider => ({ ...provider })),
  };
}

function persistConfig(
  config: AppConfig = currentConfig,
  options: { repair?: boolean } = {},
) {
  configStore.write(config, {
    rotateBackups: !options.repair,
    archivePrimary: options.repair,
  });
}

const loadedConfig = configStore.read();
const configFileToRead = loadedConfig.source;
let migratedOmniRoute = false;
if (configFileToRead && loadedConfig.value) {
  try {
    const saved = loadedConfig.value;
    currentConfig = { ...currentConfig, ...saved };
    currentConfig.yoloMode = saved.yoloMode === true;
    if (!Array.isArray(currentConfig.providers) || currentConfig.providers.length === 0) {
      currentConfig.providers = DEFAULT_PROVIDERS;
    } else {
      for (const def of DEFAULT_PROVIDERS) {
        const found = currentConfig.providers.find(p => p.id === def.id);
        if (!found) {
          currentConfig.providers.push(def);
        } else if (!found.apiKey && def.apiKey) {
          found.apiKey = def.apiKey;
        }
      }
      // Written to disk at once: the Rust core reads the profile from the file.
      migratedOmniRoute = migrateOmniRoutePreset(currentConfig.providers, DEFAULT_PROVIDERS[0].baseURL);
    }
    if (saved.baseURL && !saved.activeProviderId) {
      // Legacy config or test provided explicit baseURL/apiKey
      currentConfig.baseURL = saved.baseURL;
      currentConfig.apiKey = saved.apiKey || '';
      currentConfig.model = saved.model || 'auto/best-coding';
      const existing = currentConfig.providers.find(p => p.baseURL === saved.baseURL);
      if (existing) {
        currentConfig.activeProviderId = existing.id;
        existing.apiKey = currentConfig.apiKey;
        existing.model = currentConfig.model;
      } else {
        const custom: ProviderProfile = {
          id: 'custom_default',
          name: 'Custom Endpoint',
          baseURL: saved.baseURL,
          apiKey: currentConfig.apiKey,
          model: currentConfig.model,
          isPreset: false,
        };
        currentConfig.providers.unshift(custom);
        currentConfig.activeProviderId = custom.id;
      }
    } else {
      if (!currentConfig.activeProviderId) {
        currentConfig.activeProviderId = 'omniroute';
      }
      const active = currentConfig.providers.find(p => p.id === currentConfig.activeProviderId) || currentConfig.providers[0];
      currentConfig.baseURL = active.baseURL;
      currentConfig.apiKey = active.apiKey;
      currentConfig.model = active.model;
    }
    if (!fs.existsSync(currentConfig.workspaceDir) || !fs.statSync(currentConfig.workspaceDir).isDirectory()) {
      currentConfig.workspaceDir = process.cwd();
    } else {
      currentConfig.workspaceDir = path.resolve(currentConfig.workspaceDir);
    }
    if (Array.isArray(saved.recentWorkspaces)) {
      currentConfig.recentWorkspaces = saved.recentWorkspaces.filter((w: any) => typeof w === 'string' && fs.existsSync(w));
    }
    if (!currentConfig.recentWorkspaces.includes(currentConfig.workspaceDir)) {
      currentConfig.recentWorkspaces.unshift(currentConfig.workspaceDir);
    }
    if (loadedConfig.repaired) {
      persistConfig(currentConfig, { repair: true });
      console.warn(`[Alisa Studio] Restored settings from ${path.basename(configFileToRead)} and rewrote ${path.basename(CONFIG_FILE)}.`);
    } else if (migratedOmniRoute) {
      persistConfig(currentConfig);
      console.warn(`[Alisa Studio] Moved the OmniRoute preset to ${DEFAULT_PROVIDERS[0].baseURL} (OmniRoute's default port).`);
    }
  } catch (error) {
    console.error('[Alisa Studio] Failed to normalize saved settings:', error);
  }
} else if (loadedConfig.errors.length > 0) {
  try {
    persistConfig(currentConfig, { repair: true });
    console.warn(`[Alisa Studio] Settings files were unreadable; preserved recovery copies and wrote fresh defaults to ${CONFIG_FILE}.`);
  } catch (error) {
    console.error('[Alisa Studio] Unable to repair settings:', error);
  }
}

function getPublicConfig(config: AppConfig) {
  const maskKey = (key?: string) => {
    if (!key) return '';
    if (key.length <= 8) return '••••••••';
    return `${key.slice(0, 4)}••••${key.slice(-4)}`;
  };

  return {
    baseURL: config.baseURL,
    model: config.model,
    workspaceDir: config.workspaceDir,
    recentWorkspaces: config.recentWorkspaces || [config.workspaceDir],
    hasKey: Boolean(config.apiKey),
    apiKeyMasked: maskKey(config.apiKey),
    activeProviderId: config.activeProviderId || 'omniroute',
    yoloMode: config.yoloMode === true,
    providers: (config.providers || DEFAULT_PROVIDERS).map(p => ({
      id: p.id,
      name: p.name,
      baseURL: p.baseURL,
      model: p.model,
      isPreset: Boolean(p.isPreset),
      hasKey: Boolean(p.apiKey),
      apiKeyMasked: maskKey(p.apiKey),
      fallbackModels: p.fallbackModels ?? [],
    })),
  };
}

function pickFolderNative(): Promise<string | null> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';
    let cmd = '';
    let args: string[] = [];

    if (isWin) {
      cmd = 'powershell';
      args = [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-Command',
        "[System.Reflection.Assembly]::LoadWithPartialName('System.windows.forms') | Out-Null; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select Project Workspace'; $f.ShowNewFolderButton = $true; if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.SelectedPath) }"
      ];
    } else if (isMac) {
      cmd = 'osascript';
      args = ['-e', 'POSIX path of (choose folder with prompt "Select Project Workspace")'];
    } else {
      cmd = 'zenity';
      args = ['--file-selection', '--directory', '--title=Select Project Workspace'];
    }

    try {
      const child = spawn(cmd, args, { windowsHide: true });
      let output = '';
      child.stdout?.on('data', (chunk) => output += chunk.toString());
      child.on('close', (code) => {
        const trimmed = output.trim();
        if (code === 0 && trimmed && fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
          resolve(trimmed);
        } else {
          resolve(null);
        }
      });
      child.on('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

const sessions = new SessionStore(ALISA_SESSIONS_DIR);
/** Per-project Claude Code routing and runtimes published by the Rust core. */
const integrations = new IntegrationsReader(RUNTIME_DIR);

/** The active provider's fallback list for a run that uses `model`. */
function fallbackModelsFor(model: string): string[] {
  const active = currentConfig.providers.find(provider => provider.id === currentConfig.activeProviderId);
  return (active?.fallbackModels ?? []).filter(id => id !== model);
}

/** A provider profile's key, for an agent process routed through it (never sent to the UI). */
function providerKey(providerId: string): string | undefined {
  return currentConfig.providers.find(provider => provider.id === providerId)?.apiKey;
}

/** Run agent commands in the project's sandbox/WSL when the project asks for it. */
function execWrapperFor(workspace: string) {
  const runtime = integrations.project(workspace)?.runtime;
  if (!runtime || runtime.kind === 'local' || !runtime.agentCommands) return undefined;
  return (command: string, hostDir: string) => runtimeExecPlan(workspace, integrations.project(workspace)?.runtime, hostDir, command);
}
type SessionSavedEvent = { type: 'session_saved'; sessionId: string; status: AgentStatus; detail?: string; durationMs: number; completedAt: number; swarm?: boolean; agents?: SwarmAgent[] };
type TaskStateEvent = { type: 'task_state'; sessionId: string; status: AgentStatus; detail?: string; model: string; mode: AgentMode; startedAt: number; swarm?: boolean; yolo?: boolean; contextWindow?: number; runId?: string };
const activeTaskStates = new Map<string, { workspace: string; state: TaskStateEvent }>();
const schedules = new ScheduleStore(path.join(RUNTIME_DIR, '.alisa-schedules.json'));
const scheduler = setInterval(() => {
  schedules.tick(async schedule => {
    const workspace = schedule.workspace;
    if (!fs.existsSync(workspace)) throw new Error('Scheduled workspace no longer exists');
    const session = sessions.create(workspace);
    const agent = new Agent({ cwd: workspace, mode: 'ask', maxIterations: 10, llm: new LLMClient({ ...currentConfig, fallbackModels: fallbackModelsFor(currentConfig.model) }), onEvent(event) {
      if (event.type === 'message_added') { session.messages.push(event.message); sessions.save(session); }
    }});
    try {
      await agent.runTask(schedule.prompt);
      if (agent.getStatus() === 'error') throw new Error(`Scheduled task failed. Review chat ${session.id}`);
      return session.id;
    } finally { /* The scheduled run owns its own lifecycle; nothing to release here. */ }
  }, workspace => orchestrator.isWorkspaceBusy(workspace)).catch(err => console.error('Scheduler failed:', err.message));
}, 15000);
scheduler.unref();

const trustedOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, 'http://127.0.0.1:3050', 'http://localhost:3050', 'http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost']);

function trustedHost(host?: string) {
  try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(`http://${host}`).hostname); } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  // Enable CORS
  const origin = req.headers.origin;
  if ((origin && !trustedOrigins.has(origin)) || !trustedHost(req.headers.host)) {
    res.writeHead(403); res.end('Untrusted origin'); return;
  }
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'POST' && req.headers['content-type'] && !req.headers['content-type'].startsWith('application/json')) {
    res.writeHead(415); res.end('Use application/json'); return;
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host}`);

  if (url.pathname === '/api/git' && req.method === 'GET') {
    try { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(await gitOverview(currentConfig.workspaceDir))); }
    catch { res.writeHead(400); res.end(JSON.stringify({ error: 'Cannot read Git status. Open an initialized Git repository with at least one commit.' })); }
    return;
  }
  if (url.pathname === '/api/git/file-diff' && req.method === 'GET') {
    const filePath = url.searchParams.get('file');
    if (!filePath) { res.writeHead(400); res.end(JSON.stringify({ error: 'file parameter required' })); return; }
    try {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(await getFileDiff(currentConfig.workspaceDir, filePath)));
    } catch (err: any) {
      res.writeHead(500); res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  if (url.pathname === '/api/git/discard-file' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { filePath } = JSON.parse(body || '{}');
        if (!filePath) { res.writeHead(400); res.end(JSON.stringify({ error: 'filePath parameter required' })); return; }
        const result = await discardFileChanges(currentConfig.workspaceDir, filePath);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
      } catch (err: any) {
        res.writeHead(500); res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }
  if (url.pathname === '/api/pull-requests' && req.method === 'GET') {
    try { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ pullRequests: await listPullRequests(currentConfig.workspaceDir) })); }
    catch (err: any) { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); }
    return;
  }
  if (url.pathname === '/api/schedules' && req.method === 'GET') {
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ schedules: schedules.list(currentConfig.workspaceDir) })); return;
  }
  if (url.pathname === '/api/schedules' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 64000) throw new Error('Schedule request is too large'); }
      const data = JSON.parse(body);
      if (data.action) {
        const change = z.object({ id: z.string().uuid(), action: z.enum(['pause', 'resume', 'delete']) }).parse(data);
        schedules.update(currentConfig.workspaceDir, change.id, change.action);
      } else {
        const input = z.object({ name: z.string().trim().min(1).max(100), prompt: z.string().trim().min(1).max(20000), intervalMinutes: z.number().int().min(15).max(43200) }).parse(data);
        schedules.create({ ...input, workspace: currentConfig.workspaceDir });
      }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ schedules: schedules.list(currentConfig.workspaceDir) }));
    } catch (err: any) { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); }
    return;
  }

  if ((url.pathname === '/api/providers/models' || url.pathname === '/api/provider/models') && req.method === 'GET') {
    try {
      const providerId = url.searchParams.get('providerId') || currentConfig.activeProviderId;
      const target = currentConfig.providers.find(provider => provider.id === providerId);
      if (!target) throw new Error(`Provider "${providerId}" not found`);
      const discovered = await discoverProviderModels(target, url.searchParams.get('refresh') === 'true');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        providerId: target.id,
        providerName: target.name,
        models: discovered.models.map(model => model.id),
        modelDetails: discovered.models,
        cached: discovered.cached,
        fetchedAt: discovered.fetchedAt,
      }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to discover provider models' }));
    }
    return;
  }

  if (url.pathname === '/api/provider/test' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 64000) req.destroy(new Error('Provider test request is too large'));
    });
    req.on('end', async () => {
      try {
        // Test what is typed in the form. An empty key field means the saved
        // key, but only of the profile being edited and only for its own server.
        const parsed = body ? JSON.parse(body) : {};
        const target = testTarget(parsed && typeof parsed === 'object' ? parsed : {}, currentConfig.providers, currentConfig.activeProviderId);
        const check = await checkProvider(target);
        // The model menu fetches the list again, with context sizes.
        if (target.profile) invalidateProviderModels(target.profile.id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(check));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/providers/omniroute/quota' && req.method === 'GET') {
    const profile = currentConfig.providers.find(provider => provider.id === 'omniroute');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    if (url.searchParams.get('details') === '1') {
      if (!profile) {
        res.end(JSON.stringify({ error: 'Configure OmniRoute in Settings' }));
        return;
      }
      const details = await quotaDetails(profile, url.searchParams.get('range') || '7d', url.searchParams.get('refresh') === '1');
      res.end(JSON.stringify(details));
      return;
    }
    const quota = profile
      ? await fetchQuota(profile).catch(() => ({ remaining: null, reason: 'OmniRoute unavailable' }))
      : { remaining: null, reason: 'Configure OmniRoute in Settings' };
    res.end(JSON.stringify(quota));
    return;
  }

  // Find a running OmniRoute on this computer (its default port first).
  if (url.pathname === '/api/providers/detect' && req.method === 'GET') {
    try {
      const omniroute = currentConfig.providers.find(provider => provider.id === 'omniroute');
      const found = await detectOmniRoute(undefined, omniroute?.apiKey || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ found, defaultURL: OMNIROUTE_DEFAULT_URL }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/providers/switch' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = z.object({
          providerId: z.string().trim().min(1).max(120),
          model: z.string().trim().min(1).max(240).optional(),
        }).parse(JSON.parse(body));
        if (orchestrator.isWorkspaceBusy(currentConfig.workspaceDir)) throw new Error('Stop the active task before changing the model');
        const { providerId, model } = data;
        const nextConfig = cloneConfig();
        const target = nextConfig.providers.find(p => p.id === providerId);
        if (!target) throw new Error(`Provider "${providerId}" not found`);
        if (model) target.model = model;
        nextConfig.activeProviderId = target.id;
        nextConfig.baseURL = target.baseURL;
        nextConfig.apiKey = target.apiKey;
        nextConfig.model = target.model;
        persistConfig(nextConfig);
        currentConfig = nextConfig;
        invalidateProviderModels();
        // A model the user picks is tried again, even if it was just failing.
        resetModelFallbacks();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, config: getPublicConfig(currentConfig) }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/providers/save' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const { id, name, baseURL, apiKey, model, setActive } = data;
        if (!name || !baseURL) throw new Error('Name and Base URL are required');
        const trimmedUrl = baseURL.trim().replace(/\/+$/, '');
        const parsedURL = new URL(trimmedUrl);
        if (!['http:', 'https:'].includes(parsedURL.protocol)) throw new Error('Use an HTTP or HTTPS API URL');

        const nextConfig = cloneConfig();
        const existingIdx = nextConfig.providers.findIndex(p => p.id === id);
        const providerId = id || `custom_${Date.now()}`;
        const existing = existingIdx >= 0 ? nextConfig.providers[existingIdx] : null;

        const nextApiKey = apiKey !== undefined && apiKey !== '' ? apiKey.trim() : (existing?.apiKey || '');
        const nextModel = (model || existing?.model || 'auto/best-coding').trim();
        const nextFallbacks = data.fallbackModels === undefined ? (existing?.fallbackModels ?? []) : cleanFallbackModels(data.fallbackModels, nextModel);

        const updatedProfile: ProviderProfile = {
          id: providerId,
          name: name.trim(),
          baseURL: trimmedUrl,
          apiKey: nextApiKey,
          model: nextModel,
          isPreset: existing?.isPreset || false,
          ...(nextFallbacks.length ? { fallbackModels: nextFallbacks } : {}),
        };

        if (existingIdx >= 0) {
          nextConfig.providers[existingIdx] = updatedProfile;
        } else {
          nextConfig.providers.push(updatedProfile);
        }

        if (setActive || nextConfig.activeProviderId === providerId) {
          nextConfig.activeProviderId = providerId;
          nextConfig.baseURL = updatedProfile.baseURL;
          nextConfig.apiKey = updatedProfile.apiKey;
          nextConfig.model = updatedProfile.model;
        }

        persistConfig(nextConfig);
        currentConfig = nextConfig;
        invalidateProviderModels(providerId);
        resetModelFallbacks();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, config: getPublicConfig(currentConfig) }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/providers/delete' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const { providerId } = data;
        const nextConfig = cloneConfig();
        const target = nextConfig.providers.find(p => p.id === providerId);
        if (target?.isPreset) throw new Error('Cannot delete built-in provider presets');
        nextConfig.providers = nextConfig.providers.filter(p => p.id !== providerId);
        if (nextConfig.activeProviderId === providerId) {
          const fallback = nextConfig.providers[0];
          if (!fallback) throw new Error('At least one provider must remain');
          nextConfig.activeProviderId = fallback.id;
          nextConfig.baseURL = fallback.baseURL;
          nextConfig.apiKey = fallback.apiKey;
          nextConfig.model = fallback.model;
        }
        persistConfig(nextConfig);
        currentConfig = nextConfig;
        invalidateProviderModels(providerId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, config: getPublicConfig(currentConfig) }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/config') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getPublicConfig(currentConfig)));
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const data = JSON.parse(body);
          if (orchestrator.activeCount) throw new Error('Stop running tasks before changing settings or workspace');
          const nextConfig = cloneConfig();
          if (data.apiKey !== undefined) {
            if (typeof data.apiKey !== 'string') throw new Error('API key must be text');
            const nextApiKey = data.apiKey.trim();
            if (nextApiKey || data.clearApiKey === true) {
              nextConfig.apiKey = nextApiKey;
            }
          }
          if (data.baseURL !== undefined) {
            if (typeof data.baseURL !== 'string' || !data.baseURL.trim()) {
              throw new Error('Base URL must be a non-empty URL');
            }
            const parsedURL = new URL(data.baseURL.trim());
            if (!['http:', 'https:'].includes(parsedURL.protocol)) throw new Error('Use an HTTP or HTTPS API URL');
            nextConfig.baseURL = data.baseURL.trim().replace(/\/+$/, '');
          }
          if (data.model !== undefined) {
            if (typeof data.model !== 'string' || !data.model.trim()) {
              throw new Error('Model must be a non-empty identifier');
            }
            nextConfig.model = data.model.trim();
          }
          if (data.yoloMode !== undefined) {
            if (typeof data.yoloMode !== 'boolean') throw new Error('YOLO mode must be a boolean');
            nextConfig.yoloMode = data.yoloMode;
          }
          if (data.workspaceDir !== undefined) {
            if (typeof data.workspaceDir !== 'string' || !data.workspaceDir.trim()) {
              throw new Error('Workspace directory must be a non-empty path');
            }
            const requestedWorkspace = path.resolve(data.workspaceDir);
            if (!fs.existsSync(requestedWorkspace) || !fs.statSync(requestedWorkspace).isDirectory()) {
              throw new Error(`Workspace directory does not exist: ${data.workspaceDir}`);
            }
            nextConfig.workspaceDir = requestedWorkspace;
            const existingRecent = (nextConfig.recentWorkspaces || []).filter(w => w !== requestedWorkspace);
            nextConfig.recentWorkspaces = [requestedWorkspace, ...existingRecent].slice(0, 20);
          }

          // Keep active provider in sync with direct config changes
          const activeIdx = nextConfig.providers.findIndex(p => p.id === nextConfig.activeProviderId);
          if (activeIdx >= 0) {
            nextConfig.providers[activeIdx] = {
              ...nextConfig.providers[activeIdx],
              baseURL: nextConfig.baseURL,
              apiKey: nextConfig.apiKey,
              model: nextConfig.model,
            };
          }

          persistConfig(nextConfig);
          currentConfig = nextConfig;
          invalidateProviderModels();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, config: getPublicConfig(currentConfig) }));
        } catch (err: any) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    }
    return;
  }

  if (url.pathname === '/api/workspace/pick-folder' && req.method === 'POST') {
    try {
      const selected = await pickFolderNative();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ path: selected }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to pick folder' }));
    }
    return;
  }

  if (url.pathname === '/api/workspace/remove-recent' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (typeof data.path === 'string') {
          const nextConfig = cloneConfig();
          nextConfig.recentWorkspaces = nextConfig.recentWorkspaces.filter(w => w !== data.path);
          persistConfig(nextConfig);
          currentConfig = nextConfig;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, recentWorkspaces: currentConfig.recentWorkspaces }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/files/create' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const relPath = (data.path || '').trim();
        if (!relPath) throw new Error('Path is required');
        const full = path.isAbsolute(relPath) ? path.resolve(relPath) : path.resolve(currentConfig.workspaceDir, relPath);
        if (!isPathInsideWorkspace(full, currentConfig.workspaceDir)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Cannot create files outside active workspace' }));
          return;
        }
        if (data.isDirectory) {
          fs.mkdirSync(full, { recursive: true });
        } else {
          const dir = path.dirname(full);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          if (!fs.existsSync(full)) fs.writeFileSync(full, '', 'utf-8');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, path: relPath }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/files/reveal' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        const rel = typeof data.path === 'string' ? data.path.trim() : '';
        // A worktree id reveals inside that checkout instead of the project folder.
        const root = await checkoutRoot(typeof data.worktreeId === 'string' ? data.worktreeId : undefined);
        const target = resolveWorkspacePath(root, rel || '.');
        if (fs.existsSync(target)) {
          if (process.platform === 'win32') {
            const isDir = fs.statSync(target).isDirectory();
            spawn('explorer.exe', [isDir ? target : `/select,${target}`], { detached: true });
          } else if (process.platform === 'darwin') {
            spawn('open', ['-R', target], { detached: true });
          } else {
            spawn('xdg-open', [fs.statSync(target).isDirectory() ? target : path.dirname(target)], { detached: true });
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        res.writeHead(err?.message?.includes('outside') ? 403 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/files/tree' && req.method === 'GET') {
    try {
      // A worktree id switches the tree (and its git badges) to that checkout,
      // which is what the explorer panel shows for the active agent tab.
      const worktreeId = url.searchParams.get('worktreeId');
      const rootDir = worktreeId
        ? (await worktrees.resolvePath(currentConfig.workspaceDir, worktreeId)).meta.path
        : currentConfig.workspaceDir;
      const tree = getFileTree(rootDir, rootDir);
      const statuses = await gitStatusMap(rootDir);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: tree, workspaceDir: rootDir, statuses: Object.fromEntries(statuses) }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to read the file tree' }));
    }
    return;
  }

  // One checkout's files for the workspace explorer: view, quick edit, search.
  if (url.pathname === '/api/checkout/file' && req.method === 'GET') {
    try {
      const root = await checkoutRoot(url.searchParams.get('worktreeId'));
      const file = readCheckoutFile(root, url.searchParams.get('path') ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(file));
    } catch (err: any) {
      res.writeHead(err?.message?.includes('outside') ? 403 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to read the file' }));
    }
    return;
  }
  if (url.pathname === '/api/checkout/image' && req.method === 'GET') {
    try {
      const root = await checkoutRoot(url.searchParams.get('worktreeId'));
      const image = readCheckoutImage(root, url.searchParams.get('path') ?? '');
      // Shown through a blob URL; an SVG never runs as a page from here.
      res.writeHead(200, { 'Content-Type': image.mime, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Cache-Control': 'no-store' });
      res.end(image.bytes);
    } catch (err: any) {
      res.writeHead(err?.message?.includes('outside') ? 403 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to read the image' }));
    }
    return;
  }
  if (url.pathname === '/api/checkout/file' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > MAX_VIEW_BYTES * 2) throw new Error('The file is too large to save from here'); }
      const data = z.object({
        worktreeId: z.string().trim().min(1).max(120).optional(),
        path: z.string().trim().min(1).max(1024),
        content: z.string(),
        baseHash: z.string().trim().max(64).optional(),
      }).parse(JSON.parse(body));
      const root = await checkoutRoot(data.worktreeId);
      const saved = writeCheckoutFile(root, data.path, data.content, data.baseHash);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(saved));
    } catch (err: any) {
      const status = err instanceof FileConflictError ? 409 : err?.message?.includes('outside') ? 403 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to save the file', conflict: err instanceof FileConflictError }));
    }
    return;
  }
  if (url.pathname === '/api/checkout/search' && req.method === 'GET') {
    try {
      const root = await checkoutRoot(url.searchParams.get('worktreeId'));
      const result = await searchCheckout(root, url.searchParams.get('q') ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to search' }));
    }
    return;
  }

  if (url.pathname === '/api/commands' && req.method === 'GET') {
    try {
      const root = await checkoutRoot(url.searchParams.get('worktreeId'));
      const commands = projectCommands(root);
      const skills = discoverSkills(root, integrations.pluginSkills(currentConfig.workspaceDir))
        .filter(skill => !/^user-invocable:\s*false\s*$/mi.test(skill.content))
        .map(skill => ({ id: skill.name.toLowerCase(), skill: skill.name, group: 'Skill', detail: skill.description.slice(0, 180),
          args: '[task]', prompt: 'Apply the ' + JSON.stringify(skill.name) + ' skill to this task.' }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ commands: [...commands, ...skills] }));
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'Could not read commands in this checkout' }));
    }
    return;
  }

  if (url.pathname === '/api/skills' && req.method === 'GET') {
    const skills = discoverSkills(currentConfig.workspaceDir, integrations.pluginSkills(currentConfig.workspaceDir)).map(({ content, ...entry }) => entry);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ skills }));
    return;
  }

  if (url.pathname === '/api/integrations' && req.method === 'GET') {
    // Public summary only: routing mode, model and runtime, never tokens or keys.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(integrations.summary(currentConfig.workspaceDir)));
    return;
  }

  if (url.pathname === '/api/capabilities' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(detectCapabilities(currentConfig.workspaceDir)));
    return;
  }

  if (url.pathname === '/api/files/read' && req.method === 'GET') {
    const filePath = url.searchParams.get('path');
    if (!filePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing path' }));
      return;
    }
    const full = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(currentConfig.workspaceDir, filePath);
    if (!isPathInsideWorkspace(full, currentConfig.workspaceDir)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'File is outside the active workspace' }));
      return;
    }
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'File not found' }));
      return;
    }
    const content = fs.readFileSync(full, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ content, path: filePath }));
    return;
  }

  if (url.pathname === '/api/files/write' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        if (typeof data.path !== 'string' || !data.path.trim()) {
          throw new Error('Missing file path');
        }
        if (typeof data.content !== 'string') {
          throw new Error('File content must be text');
        }

        const requestedPath = data.path.trim();
        const fullPath = path.isAbsolute(requestedPath)
          ? path.resolve(requestedPath)
          : path.resolve(currentConfig.workspaceDir, requestedPath);
        if (!isPathInsideWorkspace(fullPath, currentConfig.workspaceDir)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File is outside the active workspace' }));
          return;
        }
        if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }

        if (typeof data.originalContent === 'string' && fs.readFileSync(fullPath, 'utf8') !== data.originalContent) {
          res.writeHead(409); res.end(JSON.stringify({ error: 'File changed on disk. Reopen it and review the changes before saving.' })); return;
        }
        await writeFileTool.execute(
          { path: requestedPath, content: data.content },
          {
            cwd: currentConfig.workspaceDir,
            sessionId: 'editor',
            env: {},
            emitEvent: () => undefined,
          },
        );

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, path: requestedPath }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || 'Unable to save file' }));
      }
    });
    return;
  }

  if (url.pathname === '/api/terminal' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        if (typeof data.command !== 'string' || !data.command.trim()) {
          throw new Error('Command must be a non-empty string');
        }
        const timeout = Number(data.timeout_s ?? 60);
        if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 300) {
          throw new Error('Timeout must be between 1 and 300 seconds');
        }

        const requestedWorkdir = typeof data.workdir === 'string' && data.workdir.trim()
          ? data.workdir.trim()
          : currentConfig.workspaceDir;
        const workdir = path.isAbsolute(requestedWorkdir)
          ? path.resolve(requestedWorkdir)
          : path.resolve(currentConfig.workspaceDir, requestedWorkdir);
        if (!isPathInsideWorkspace(workdir, currentConfig.workspaceDir)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Command directory is outside the active workspace' }));
          return;
        }
        if (!fs.existsSync(workdir) || !fs.statSync(workdir).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Command directory not found' }));
          return;
        }

        const result = await terminalTool.execute(
          { command: data.command.trim(), timeout_s: timeout, workdir },
          {
            cwd: currentConfig.workspaceDir,
            sessionId: 'terminal-ui',
            env: {},
            emitEvent: () => undefined,
          },
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: result.exitCode === 0, ...result }));
      } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || 'Unable to execute command' }));
      }
    });
    return;
  }

  // Auto-Update Engine Endpoint
  if (url.pathname === '/api/update/check' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      upToDate: null,
      version: '1.0.0',
      preinstalledSkillsCount: 5,
      lastChecked: new Date().toISOString(),
      status: 'Automatic updates are not configured for this Tauri build. Check GitHub Releases manually.'
    }));
    return;
  }
  if (url.pathname === '/api/sessions/search' && req.method === 'GET') {
    try {
      const workspace = activeWorkspace(url.searchParams.get('workspace') || undefined);
      const query = url.searchParams.get('q') || '';
      const includeArchived = url.searchParams.get('includeArchived') !== 'false';
      const matches = sessions.search(workspace, query).filter(session => includeArchived || !session.archived);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workspaceDir: workspace,
        sessions: matches.map(({ messages, ...summary }) => ({ ...summary, messageCount: messages.length })),
      }));
    } catch (err: any) { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); }
    return;
  }
  if (url.pathname === '/api/worktrees/annotations' && req.method === 'GET') {
    try {
      const id = url.searchParams.get('id');
      if (!id) throw new Error('Worktree id is required');
      // Prove the id maps to a real worktree before exposing its notes.
      await worktrees.resolvePath(currentConfig.workspaceDir, id);
      const annotations = annotationsStore.list(id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ worktreeId: id, annotations, prompt: formatAnnotationsForAgent(annotations.filter(entry => !entry.resolved)) }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to read annotations' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/annotate' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 32000) throw new Error('Annotation request is too large'); }
      const parsed = z.object({
        action: z.enum(['add', 'update', 'delete']).default('add'),
        id: z.string().trim().min(1).max(120).optional(),
        worktreeId: z.string().trim().min(1).max(120).optional(),
        filePath: z.string().trim().min(1).max(512).optional(),
        line: z.number().int().min(1).max(1000000).optional(),
        side: z.enum(['new', 'old']).optional(),
        comment: z.string().trim().min(1).max(4000).optional(),
        resolved: z.boolean().optional(),
      }).parse(JSON.parse(body));

      if (parsed.action === 'add') {
        if (!parsed.worktreeId || !parsed.filePath || parsed.line === undefined || !parsed.comment) {
          throw new Error('worktreeId, filePath, line and comment are required');
        }
        await worktrees.resolvePath(currentConfig.workspaceDir, parsed.worktreeId);
        const annotation = annotationsStore.add({
          worktreeId: parsed.worktreeId,
          filePath: parsed.filePath,
          line: parsed.line,
          side: parsed.side,
          comment: parsed.comment,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(annotation));
        return;
      }

      if (!parsed.id) throw new Error('Annotation id is required');
      const existing = annotationsStore.get(parsed.id);
      if (!existing) throw new Error('Unknown annotation');
      await worktrees.resolvePath(currentConfig.workspaceDir, existing.worktreeId);

      if (parsed.action === 'delete') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ deleted: annotationsStore.remove(parsed.id) }));
        return;
      }

      const updated = annotationsStore.update(parsed.id, {
        comment: parsed.comment,
        resolved: parsed.resolved,
        line: parsed.line,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(updated));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to update annotation' }));
    }
    return;
  }
  if (url.pathname === '/api/coordinator' && req.method === 'GET') {
    try {
      const workspace = currentConfig.workspaceDir;
      const agents = await detectCliAgents({ cwd: workspace, includeVersions: false, verifyYolo: false });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workers: coordinatorFor(workspace).listWorkers(),
        capacity: orchestrator.capacity,
        activeRuns: orchestrator.activeCount,
        yoloMode: currentConfig.yoloMode === true,
        cliAgents: agents.filter(agent => agent.installed).map(agent => ({ id: agent.id, label: agent.label })),
      }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to read coordinator state' }));
    }
    return;
  }
  if (url.pathname === '/api/coordinator/verify' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 32000) throw new Error('Verify request is too large'); }
      const data = z.object({
        worktreeId: z.string().trim().min(1).max(120).optional(),
        includeBuild: z.boolean().optional(),
        timeoutMs: z.number().int().min(5000).max(1800000).optional(),
      }).parse(JSON.parse(body || '{}'));
      const report = await coordinatorFor(currentConfig.workspaceDir).verify(data);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(report));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to run verification' }));
    }
    return;
  }
  if (url.pathname === '/api/cli-agents' && req.method === 'GET') {
    try {
      const includeVersions = url.searchParams.get('versions') !== '0';
      // `--help` is probed only when asked for, so opening the picker stays fast.
      const verifyYolo = url.searchParams.get('verifyYolo') !== '0';
      const agents = await detectCliAgents({ cwd: currentConfig.workspaceDir, includeVersions, verifyYolo });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ agents, running: cliRunner.activeCount, yoloMode: currentConfig.yoloMode === true }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to detect CLI agents' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees' && req.method === 'GET') {
    try {
      const workspace = currentConfig.workspaceDir;
      const info = await worktrees.repoInfo(workspace);
      const records = info.repoRoot ? await worktrees.list(workspace) : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ...info,
        worktrees: records,
        runs: orchestrator.active().filter(run => run.workspace === workspace),
        capacity: orchestrator.capacity,
      }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to list worktrees' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 128000) throw new Error('Worktree request is too large'); }
      const data = z.object({
        title: z.string().trim().min(1).max(200),
        prompt: z.string().max(20000).optional(),
        baseRef: z.string().trim().min(1).max(300).optional(),
        engine: z.enum(['alisa', 'cli']).optional(),
        cliAgentId: z.string().trim().min(1).max(80).optional(),
        sessionId: z.string().trim().min(1).max(120).optional(),
      }).parse(JSON.parse(body));
      const record = await worktrees.create({ workspace: currentConfig.workspaceDir, ...data });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(record));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to create worktree' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/diff' && req.method === 'GET') {
    try {
      const id = url.searchParams.get('id');
      if (!id) throw new Error('Worktree id is required');
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, id);
      const paths = url.searchParams.getAll('path').filter(Boolean).slice(0, 200);
      const files = await worktreeFileDiffs({ worktreePath: meta.path, baseRef: meta.baseRef, paths: paths.length ? paths : undefined });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ worktreeId: meta.id, baseRef: meta.baseRef, files }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to read worktree diff' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/commit' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 64000) throw new Error('Commit request is too large'); }
      const data = z.object({
        id: z.string().trim().min(1).max(120),
        message: z.string().trim().min(1).max(4000),
        paths: z.array(z.string().trim().min(1).max(512)).max(500).optional(),
      }).parse(JSON.parse(body));
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, data.id);
      const result = await commitWorktree({ worktreePath: meta.path, message: data.message, paths: data.paths });
      await worktrees.update(meta.id, {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, ...result }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to commit worktree changes' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/merge' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 32000) throw new Error('Merge request is too large'); }
      const data = z.object({
        id: z.string().trim().min(1).max(120),
        message: z.string().trim().max(4000).optional(),
        strategy: z.enum(['merge', 'squash', 'rebase']).optional(),
      }).parse(JSON.parse(body));
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, data.id);
      const info = await worktrees.repoInfo(currentConfig.workspaceDir);
      if (!info.repoRoot) throw new Error('Git worktrees are not available for this workspace');
      const result = await mergeBranch({ repoRoot: info.repoRoot, mainWorktreePath: info.repoRoot, branch: meta.branch, message: data.message, strategy: data.strategy, worktreePath: meta.path });
      if (result.merged) await worktrees.update(meta.id, {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...result, worktreeId: meta.id, branch: meta.branch }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to merge worktree' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/merge-preview' && req.method === 'GET') {
    try {
      const id = url.searchParams.get('id');
      if (!id) throw new Error('Worktree id is required');
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, id);
      const info = await worktrees.repoInfo(currentConfig.workspaceDir);
      if (!info.repoRoot) throw new Error('Git worktrees are not available for this workspace');
      const preview = await previewMerge({ repoRoot: info.repoRoot, mainWorktreePath: info.repoRoot, branch: meta.branch });
      const [mainClean, worktreeClean, merging] = await Promise.all([
        isWorktreeClean(info.repoRoot).catch(() => false),
        isWorktreeClean(meta.path).catch(() => false),
        mergeInProgress(meta.path).catch(() => false),
      ]);
      const unresolved = merging ? await conflictedFiles(meta.path).catch(() => [] as string[]) : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...preview, mainClean, worktreeClean, merging, unresolved, worktreeId: meta.id, branch: meta.branch }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to check the merge' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/update' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 8000) throw new Error('Update request is too large'); }
      const data = z.object({ id: z.string().trim().min(1).max(120), abort: z.boolean().optional() }).parse(JSON.parse(body));
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, data.id);
      const info = await worktrees.repoInfo(currentConfig.workspaceDir);
      if (!info.repoRoot) throw new Error('Git worktrees are not available for this workspace');
      let result;
      if (data.abort) {
        await abortWorktreeUpdate(meta.path);
        result = { updated: false, conflicted: false, alreadyUpToDate: false, conflicts: [], message: 'Update aborted; the worktree is back where it was' };
      } else {
        const target = await currentBranch(info.repoRoot);
        if (!target) throw new Error('Check out a branch in the main workspace first');
        result = await updateWorktreeFromBase({ worktreePath: meta.path, target });
      }
      await worktrees.update(meta.id, {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...result, worktreeId: meta.id, branch: meta.branch }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to update the worktree' }));
    }
    return;
  }
  // Pull requests per worktree branch, through the user's own `gh`.
  if (url.pathname === '/api/worktrees/pr' && req.method === 'GET') {
    try {
      const id = url.searchParams.get('id');
      if (!id) throw new Error('Worktree id is required');
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, id);
      const cached = prStatusCache.get(meta.id);
      const fresh = url.searchParams.get('fresh') === '1';
      const status = !fresh && cached && Date.now() - cached.at < PR_STATUS_TTL_MS
        ? cached.status
        : await pullRequestStatus(meta.path, meta.branch);
      prStatusCache.set(meta.id, { at: Date.now(), status });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ worktreeId: meta.id, branch: meta.branch, ...status, ...(status.available && status.pr ? { fixPrompt: status.pr.summary.failed ? failingChecksPrompt(status.pr) : undefined } : {}) }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to read the pull request' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/pr-draft' && req.method === 'GET') {
    try {
      const id = url.searchParams.get('id');
      if (!id) throw new Error('Worktree id is required');
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, id);
      const draft = await draftPullRequest(meta.path, meta.title, meta.baseRef);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...draft, branch: meta.branch, base: baseBranch(meta.baseRef) ?? null }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to draft the pull request' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/pr' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 128000) throw new Error('Pull request is too large'); }
      const data = z.object({
        id: z.string().trim().min(1).max(120),
        title: z.string().trim().min(1).max(256),
        body: z.string().max(60000).default(''),
        draft: z.boolean().optional(),
      }).parse(JSON.parse(body));
      const { meta } = await worktrees.resolvePath(currentConfig.workspaceDir, data.id);
      const created = await createPullRequest({ cwd: meta.path, branch: meta.branch, baseRef: meta.baseRef, title: data.title, body: data.body, draft: data.draft });
      prStatusCache.delete(meta.id);
      await worktrees.update(meta.id, {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(created));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to create the pull request' }));
    }
    return;
  }
  if (url.pathname === '/api/open-url' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 4000) throw new Error('URL is too long'); }
      const target = safeExternalUrl(JSON.parse(body)?.url);
      if (!target) throw new Error('Only https links open in the browser');
      // Handed to the system's URL handler as one argument, never through a shell.
      const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', target]]
        : process.platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];
      spawn(command, args as string[], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ opened: true }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to open the link' }));
    }
    return;
  }
  if (url.pathname === '/api/worktrees/remove' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 32000) throw new Error('Remove request is too large'); }
      const data = z.object({
        id: z.string().trim().min(1).max(120),
        deleteBranch: z.boolean().optional(),
      }).parse(JSON.parse(body));
      const workspace = currentConfig.workspaceDir;
      if (orchestrator.active().some(run => run.workspace === workspace && run.worktreeId === data.id)) {
        throw new Error('Stop the agent in this worktree before removing it');
      }
      const result = await worktrees.remove({ workspace, id: data.id, deleteBranch: data.deleteBranch === true });
      annotationsStore.clear(data.id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to remove worktree' }));
    }
    return;
  }
  if (url.pathname === '/api/goals' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 64000) throw new Error('Goal request is too large'); }
      const goalStepSchema = z.object({
        id: z.string().trim().min(1).max(80),
        title: z.string().trim().min(1).max(240),
        status: z.enum(['pending', 'in_progress', 'completed', 'blocked']),
      });
      const goalSchema = z.object({
        id: z.string().trim().min(1).max(120).optional(),
        title: z.string().trim().min(1).max(240),
        description: z.string().max(2000).optional(),
        status: z.enum(['active', 'completed', 'paused', 'blocked']),
        progress: z.number().int().min(0).max(100),
        steps: z.array(goalStepSchema).max(30).default([]),
        createdAt: z.number().finite().positive().optional(),
        updatedAt: z.number().finite().positive().optional(),
      });
      const data = z.object({ sessionId: z.string().trim().min(1).max(120), goal: goalSchema.nullable() }).parse(JSON.parse(body));
      const session = sessions.get(currentConfig.workspaceDir, data.sessionId);
      if (orchestrator.active().some(run => run.sessionId === session.id && run.workspace === currentConfig.workspaceDir)) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'This chat is running a task. Wait for it to finish before editing the goal.' }));
        return;
      }
      const goal: Goal | undefined = data.goal === null ? undefined : {
        id: data.goal.id || `goal_${Date.now()}`,
        title: data.goal.title,
        description: data.goal.description || '',
        status: data.goal.status,
        progress: data.goal.progress,
        steps: data.goal.steps,
        createdAt: data.goal.createdAt || session.goal?.createdAt || Date.now(),
        updatedAt: Date.now(),
      };
      const saved = sessions.update(currentConfig.workspaceDir, session.id, { goal });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, goal: saved.goal }));
    } catch (err: any) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message || 'Unable to save goal' }));
    }
    return;
  }
  if (url.pathname === '/api/sessions/action' && req.method === 'POST') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 64000) throw new Error('Session request is too large'); }
      const data = z.object({
        id: z.string().trim().min(1).max(120),
        action: z.enum(['rename', 'pin', 'unpin', 'archive', 'restore', 'set_model', 'set_swarm']),
        title: z.string().trim().min(1).max(120).optional(),
        model: z.string().trim().min(1).max(240).optional(),
        swarm: z.boolean().optional(),
      }).parse(JSON.parse(body));
      if (data.action === 'set_model' && !data.model) throw new Error('Model is required');
      if (data.action === 'set_swarm' && data.swarm === undefined) throw new Error('Swarm state is required');
      const patch = data.action === 'rename'
        ? { title: data.title || '' }
        : data.action === 'pin'
          ? { pinned: true }
          : data.action === 'unpin'
            ? { pinned: false }
            : data.action === 'archive'
              ? { archived: true }
              : data.action === 'restore'
              ? { archived: false }
              : data.action === 'set_model'
                ? { model: data.model! }
                : { swarm: data.swarm! };
      const session = sessions.update(currentConfig.workspaceDir, data.id, patch);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, session: (({ messages, ...summary }) => summary)(session) }));
    } catch (err: any) { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); }
    return;
  }
  if (url.pathname === '/api/sessions' && req.method === 'GET') {
    try {
      const workspace = activeWorkspace(url.searchParams.get('workspace') || undefined);
      const session = sessions.get(workspace, url.searchParams.get('id') || undefined);
      const includeArchived = url.searchParams.get('includeArchived') !== 'false';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workspaceDir: workspace,
        sessionId: session.id,
        messages: session.messages,
        plan: session.plan || [],
        goal: session.goal,
        sessions: sessions.list(workspace, { includeArchived }).map(({ messages, ...summary }) => ({ ...summary, messageCount: messages.length })),
      }));
    } catch (err: any) { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); }
    return;
  }
  if (url.pathname === '/api/sessions' && req.method === 'POST') {
    if (orchestrator.isWorkspaceBusy(currentConfig.workspaceDir)) { res.writeHead(409); res.end(JSON.stringify({ error: 'Stop the active task before creating a chat' })); return; }
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 16000) throw new Error('Session request is too large'); }
      const data: { title?: string; mode?: AgentMode } = body
        ? z.object({ title: z.string().trim().min(1).max(120).optional(), mode: z.enum(['ask', 'plan', 'code', 'auto']).optional() }).parse(JSON.parse(body))
        : {};
      const session = sessions.create(currentConfig.workspaceDir);
      if (data.title || data.mode) sessions.update(currentConfig.workspaceDir, session.id, { title: data.title, mode: data.mode });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionId: session.id }));
    } catch (err: any) { res.writeHead(400); res.end(JSON.stringify({ error: err.message })); }
    return;
  }
  if (url.pathname === '/api/rollback' && req.method === 'POST') {
    try {
      if (orchestrator.activeCount) throw new Error('Stop active tasks before rollback');
      const tx = getTxManager(currentConfig.workspaceDir);
      const rollbackResult = await tx.rollbackLatest();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rollbackResult));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: err.message }));
    }
    return;
  }

  if (url.pathname.startsWith('/api/')) { res.writeHead(404); res.end(JSON.stringify({ error: 'API route not found' })); return; }

  // Serve static UI assets from dist folder
  let distDir = path.join(__dirname, '../dist');
  if (!fs.existsSync(distDir)) {
    distDir = path.join(process.cwd(), 'dist');
  }
  if (!fs.existsSync(distDir) && process.env.ALISA_RESOURCES_DIR) {
    distDir = path.join(process.env.ALISA_RESOURCES_DIR, 'dist');
  }

  let reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
  try { reqPath = decodeURIComponent(reqPath); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Malformed URL path' }));
    return;
  }
  const distRoot = path.resolve(distDir);
  const requestedFile = path.resolve(distRoot, `.${reqPath}`);
  const relativeFile = path.relative(distRoot, requestedFile);
  const insideDist = relativeFile !== '..' && !relativeFile.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeFile);
  let filePath = insideDist ? requestedFile : path.join(distRoot, 'index.html');

  // If path doesn't exist directly, fallback to index.html for SPA routing
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(distRoot, 'index.html');
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const mimeTypes: Record<string, string> = {
      '.html': 'text/html',
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.ttf': 'font/ttf',
    };
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

/**
 * Per-file git status for the explorer badges.
 *
 * Read through one porcelain call so the whole tree costs a single git process,
 * and every entry is validated as a repo-relative path before it is returned.
 */
async function gitStatusMap(cwd: string): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  if (!fs.existsSync(cwd)) return statuses;
  try {
    const { stdout } = await runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const tokens = stdout.split('\0').filter(token => token.length > 0);
    for (let index = 0; index < tokens.length;) {
      const code = tokens[index];
      index += 1;
      if (code.length < 2) continue;
      const isPair = code[0] === 'R' || code[0] === 'C';
      const filePath = isPair ? tokens[index + 1] : tokens[index];
      index += isPair ? 2 : 1;
      if (!filePath) continue;
      const normalized = filePath.split(path.sep).join('/');
      if (path.isAbsolute(filePath) || normalized.split('/').includes('..')) continue;
      statuses.set(normalized, `${code[0]}${code[1]}`);
    }
  } catch {
    // A non-git directory simply has no badges.
  }
  return statuses;
}

function getFileTree(dir: string, base: string, depth = 0): any[] {
  if (depth > 4) return [];
  const IGNORED = new Set([
    'node_modules',
    '.git',
    'dist',
    'release',
    'build',
    '.next',
    '.cache',
    '.ichigo-sessions',
    '.alisa-sessions',
    '.ichigo-snapshots',
    'config.json',
    '.ichigo-config.json',
    'work.md',
  ]);
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries
      .filter(e => !IGNORED.has(e.name) && (!e.name.startsWith('.') || e.name === '.env.example'))
      .map(e => {
        const full = path.join(dir, e.name);
        const rel = path.relative(base, full);
        if (e.isDirectory()) {
          return {
            name: e.name,
            path: rel,
            type: 'directory',
            children: getFileTree(full, base, depth + 1),
          };
        }
        return {
          name: e.name,
          path: rel,
          type: 'file',
          size: fs.statSync(full).size,
        };
      });
  } catch {
    return [];
  }
}

/** The folder of a checkout: the project, or a worktree validated against `git worktree list`. */
async function checkoutRoot(worktreeId: string | null | undefined): Promise<string> {
  const id = worktreeId?.trim();
  if (!id) return currentConfig.workspaceDir;
  return (await worktrees.resolvePath(currentConfig.workspaceDir, id)).meta.path;
}

function isPathInsideWorkspace(filePath: string, workspaceDir: string): boolean {
  try { resolveWorkspacePath(workspaceDir, filePath); return true; } catch { return false; }
}

function activeWorkspace(requested?: string): string {
  if (!requested) return currentConfig.workspaceDir;
  const active = path.resolve(currentConfig.workspaceDir);
  const candidate = path.resolve(requested);
  if (candidate === active) return currentConfig.workspaceDir;
  try {
    if (fs.realpathSync(candidate) === fs.realpathSync(active)) return currentConfig.workspaceDir;
  } catch { /* Report an invalid or non-active workspace below. */ }
  throw new Error('Session workspace must match the active project');
}

// Agent orchestration ---------------------------------------------------------
//
// Task lifecycle lives in `OrchestratorRegistry` instead of a WebSocket closure
// so several agents can run at once (one per worktree) and keep running when
// the UI reconnects. The socket is only a subscriber.

const orchestrator = new OrchestratorRegistry({
  maxParallel: Math.max(1, Number(process.env.ALISA_MAX_PARALLEL_AGENTS || 4) || 4),
});

/** Git worktrees owned by the orchestrator, one per parallel agent. */
const worktrees = new WorktreeRegistry({ runtimeDir: RUNTIME_DIR, copyFilesFor: workspace => integrations.copyFiles(workspace) });

/** Reviewer comments pinned to diff lines. */
const annotationsStore = new AnnotationStore(RUNTIME_DIR);

/**
 * Coordinator events are pushed to every socket.
 *
 * Workers started by the coordinator run on their own sockets' broadcasts, so
 * their events already reach the UI. This fan-out only covers the
 * coordinator-specific bookkeeping (worker started/updated/merged, verification
 * results), which the sockets know nothing about.
 */
const workspaceListeners = new Set<(workspace: string, channel: string, event: Record<string, any>) => void>();
const workspaceApprovals = new Map<string, { workspace: string; channel: string; event: Record<string, any> }>();

function broadcastWorkspace(workspace: string, channel: string, event: unknown) {
  if (!event || typeof event !== 'object') return;
  for (const listener of [...workspaceListeners]) {
    try { listener(workspace, channel, event as Record<string, any>); } catch { /* A bad listener must not break a run. */ }
  }
}

function workspaceRunEvents(workspace: string, channel: string, runId: string, coordinatorWorker = false): TaskBroadcast {
  return event => {
    const frame: Record<string, any> = { ...event, runId, coordinatorWorker };
    if (frame.type === 'approval_requested') {
      workspaceApprovals.set(frame.resolveId, { workspace, channel, event: frame });
    } else if (frame.type === 'approval_resolved') {
      workspaceApprovals.delete(frame.resolveId);
    }
    broadcastWorkspace(workspace, channel, frame);
    if (coordinatorWorker && (frame.type === 'approval_requested' || frame.type === 'approval_resolved')) {
      broadcastWorkspace(workspace, 'coordinator', frame);
    }
  };
}

/** Pending approval prompts, shared by every run so a reply can arrive on any socket. */
const approvalResolvers = new Map<string, (approved: boolean) => void>();

function latestTaskStateForWorkspace(workspace: string, sessionId?: string): TaskStateEvent | undefined {
  let latest: TaskStateEvent | undefined;
  for (const [id, entry] of activeTaskStates) {
    if (entry.workspace !== workspace || orchestrator.snapshot(id)?.worktreeId) continue;
    if (sessionId && entry.state.sessionId !== sessionId) continue;
    if (!latest || entry.state.startedAt >= latest.startedAt) latest = entry.state;
  }
  return latest;
}

function mapAgentStatusToRunStatus(status: AgentStatus): RunStatus {
  if (status === 'done') return 'done';
  if (status === 'idle') return 'cancelled';
  if (status === 'error') return 'error';
  // Anything else means the run ended without a terminal agent status.
  return 'error';
}

type TaskBroadcast = (event: AgentEvent | SessionSavedEvent | TaskStateEvent | Record<string, any>) => void;

function createApprovalRequester(broadcast: TaskBroadcast, runId?: string) {
  return (action: string, details: Record<string, unknown>, signal: AbortSignal) => new Promise<boolean>(resolve => {
    const resolveId = crypto.randomUUID();
    const finish = (approved: boolean) => {
      approvalResolvers.delete(resolveId);
      signal.removeEventListener('abort', cancel);
      clearTimeout(timer);
      broadcast({ type: 'approval_resolved', resolveId, runId });
      resolve(approved);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, 5 * 60 * 1000);
    approvalResolvers.set(resolveId, finish);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) { cancel(); return; }
    broadcast({ type: 'approval_requested', action, details, resolveId, runId });
  });
}

export interface SessionTaskParams {
  runId: string;
  signal: AbortSignal;
  workspace: string;
  /** Working directory for the agent: a worktree path, or the workspace itself. */
  cwd: string;
  sessionId: string;
  prompt: string;
  mode: AgentMode;
  model: string;
  swarm: boolean;
  skills: string[];
  maxSupervisorRounds?: number;
  broadcast: TaskBroadcast;
}

/**
 * Run one Alisa agent (or staged swarm) to completion inside `cwd`.
 *
 * The behaviour mirrors the original single-socket implementation: the session
 * is updated as events arrive, a supervisor can send continuation directives,
 * and a `session_saved` event is always emitted with the final status.
 */
async function executeSessionTask(params: SessionTaskParams): Promise<{ status: RunStatus; detail: string }> {
  const { workspace, cwd, sessionId, prompt, mode, model, swarm, skills, broadcast, signal } = params;
  const session = sessions.get(cwd, sessionId);
  const useYolo = currentConfig.yoloMode === true;
  const contextWindow = contextWindowForModel(currentConfig.activeProviderId, model);
  const effectiveRetries = typeof currentConfig.maxRetries === 'number'
    ? currentConfig.maxRetries
    : (isTestEnv ? 1 : 100);
  const maxSupervisorRounds = params.maxSupervisorRounds ?? (isTestEnv ? 0 : 5);
  const startedAt = Date.now();

  session.mode = mode;
  session.model = model;
  session.swarm = swarm;
  sessions.save(session);

  const taskState: TaskStateEvent = {
    type: 'task_state',
    sessionId: session.id,
    status: 'thinking',
    detail: swarm ? 'Starting agent swarm' : 'Starting task',
    model,
    mode,
    startedAt,
    swarm,
    yolo: useYolo,
    contextWindow,
    runId: params.runId,
  };
  activeTaskStates.set(params.runId, { workspace, state: taskState });
  broadcast(taskState);

  let agent: Agent | undefined;
  let swarmRunner: SwarmRunner | undefined;
  const activeAgents: Agent[] = [];
  const requestApproval = createApprovalRequester(broadcast, params.runId);
  const cancel = () => {
    swarmRunner?.abort();
    for (const worker of activeAgents) worker.abort();
  };
  signal.addEventListener('abort', cancel, { once: true });

  const handleAgentEvent = (event: AgentEvent) => {
    if (event.type === 'status_change') {
      const overallStatus = swarm && (event.status === 'done' || event.status === 'idle') ? 'acting' : event.status;
      const prefix = event.agentRole ? `${event.agentRole}: ` : '';
      taskState.status = overallStatus;
      taskState.detail = prefix + (event.detail || event.status);
      activeTaskStates.set(params.runId, { workspace, state: taskState });
    }
    if (event.type === 'message_added') {
      const internalSwarmPrompt = swarm && Boolean(event.agentRole) && event.message.role === 'user';
      if (!internalSwarmPrompt) {
        session.messages.push(event.message);
        sessions.save(session);
      } else {
        return;
      }
    }
    if (event.type === 'plan_update') {
      session.plan = event.items;
      sessions.save(session);
    }
    if (event.type === 'goal_update') {
      session.goal = event.goal;
      sessions.save(session);
    }
    broadcast(event);
  };

  try {
    try {
      const userMessage = {
        id: `msg_user_${Date.now()}`,
        role: 'user' as const,
        content: prompt,
        timestamp: Date.now(),
      };
      session.messages.push(userMessage);
      sessions.save(session);
      broadcast({ type: 'message_added', message: userMessage });

      const supervisor = new TaskSupervisor({ llmConfig: { ...currentConfig, model } });
      let supervisorRound = 0;
      let currentPrompt = prompt;

      while (!signal.aborted) {
        if (swarm) {
          swarmRunner = new SwarmRunner({
            cwd,
            sessionId: session.id,
            prompt: currentPrompt,
            history: [...session.messages],
            skillNames: skills,
            llmConfig: { ...currentConfig, model, fallbackModels: fallbackModelsFor(model), maxRetries: effectiveRetries },
            contextWindow,
            autoApprove: useYolo,
            maxRetries: effectiveRetries,
            goal: session.goal,
            requestApproval,
            execWrapper: execWrapperFor(workspace),
            pluginSkills: integrations.pluginSkills(workspace),
            alwaysOnRules: integrations.alwaysOnRules(workspace),
            onEvent: handleAgentEvent,
            onGoalUpdate: goal => { session.goal = goal; sessions.save(session); },
            onAgentCreated: worker => activeAgents.push(worker),
          });
          const result = await swarmRunner.run();
          taskState.status = result.status;
          taskState.detail = result.detail;
          activeTaskStates.set(params.runId, { workspace, state: taskState });
        } else {
          agent = new Agent({
            cwd,
            sessionId: session.id,
            mode,
            goal: session.goal,
            contextWindow,
            autoApprove: useYolo,
            maxRetries: effectiveRetries,
            requestApproval,
            execWrapper: execWrapperFor(workspace),
            pluginSkills: integrations.pluginSkills(workspace),
            alwaysOnRules: integrations.alwaysOnRules(workspace),
            llm: new LLMClient({ ...currentConfig, model, fallbackModels: fallbackModelsFor(model), maxRetries: effectiveRetries }),
            onEvent: handleAgentEvent,
          });
          activeAgents.push(agent);
          await agent.runTask(currentPrompt, [...session.messages], skills);
        }

        const isCancelled = agent?.getStatus() === 'idle' || taskState.status === 'idle' || signal.aborted;
        if (isCancelled || supervisorRound >= maxSupervisorRounds) break;

        // Supervisor completion check ("ไล่เช็คงานยังไม่เสร็จก็สั่งงานต่อให้ไปอัตโนมัติ")
        const assessment = await supervisor.assessCompletion(prompt, session.messages, session.goal, signal);
        if (signal.aborted) break;
        if (assessment.needsContinuation && assessment.nextDirective) {
          supervisorRound += 1;
          const directive = assessment.nextDirective;
          const supervisorMessage = {
            id: `msg_supervisor_${Date.now()}`,
            role: 'user' as const,
            content: directive,
            timestamp: Date.now(),
            metadata: { supervisor: true, supervisorRound, directiveType: 'continuation' as const },
          };
          session.messages.push(supervisorMessage);
          sessions.save(session);
          broadcast({ type: 'message_added', message: supervisorMessage });
          broadcast({ type: 'supervisor_intervention', directive, reason: 'incomplete' });
          broadcast({
            type: 'status_change',
            status: 'self_correcting',
            detail: `👑 Supervisor สั่งงานต่ออัตโนมัติ (รอบที่ ${supervisorRound}/${maxSupervisorRounds}): ${assessment.reason}`,
          });
          currentPrompt = directive;
          activeAgents.length = 0;
          swarmRunner = undefined;
          agent = undefined;
          continue;
        }

        break;
      }
    } finally {
      const finalStatus = signal.aborted ? 'idle' : swarmRunner
        ? (taskState.status || 'done')
        : (agent?.getStatus() || (taskState.status ?? 'error'));
      const finalDetail = signal.aborted ? 'Stopped by user' : taskState.detail ||
        (finalStatus === 'done' ? 'Completed' : finalStatus === 'idle' ? 'Cancelled' : 'Task completed');
      const durationMs = Math.max(0, Date.now() - startedAt);
      const completedAt = Date.now();
      const lastRun: SavedRun = { status: finalStatus, detail: finalDetail, durationMs, completedAt };
      session.lastRun = lastRun;
      sessions.save(session);
      const completedSwarm = Boolean(swarmRunner);
      const completedAgents = swarmRunner?.getAgents();
      activeTaskStates.delete(params.runId);
      broadcast({
        type: 'session_saved',
        sessionId: session.id,
        status: finalStatus,
        detail: finalDetail,
        durationMs,
        completedAt,
        swarm: completedSwarm,
        agents: completedAgents,
      });
      runOutcomes.set(params.runId, { status: mapAgentStatusToRunStatus(finalStatus), detail: finalDetail });
    }

    const outcome = runOutcomes.get(params.runId) ?? { status: 'error' as RunStatus, detail: 'Task ended without a status' };
    return outcome;
  } catch (err: any) {
    const message = err?.message || 'Task failed';
    broadcast({ type: 'error', message });
    broadcast({ type: 'status_change', status: agent?.getStatus() || 'error', detail: message });
    return { status: agent?.getStatus() === 'done' ? 'done' : 'error', detail: message };
  } finally {
    runOutcomes.delete(params.runId);
    signal.removeEventListener('abort', cancel);
  }
}

/** Final status recorded by the inner `finally`, read by the outer return. */
const runOutcomes = new Map<string, { status: RunStatus; detail: string }>();

const cliRunner = new CliAgentRunner();

export interface CliTaskParams {
  runId: string;
  signal: AbortSignal;
  workspace: string;
  cwd: string;
  sessionId: string;
  prompt: string;
  agentId: string;
  model?: string;
  broadcast: TaskBroadcast;
}

/**
 * Run an external CLI agent (OpenCode, Claude Code, Codex, ...) as a child
 * process inside `cwd`.
 *
 * The transcript is persisted into the same session as the built-in engine so
 * both kinds of work are reviewable in one place, and each chunk is forwarded
 * live so the dashboard tile streams output.
 */
async function executeCliTask(params: CliTaskParams): Promise<{ status: RunStatus; detail: string }> {
  const { workspace, cwd, sessionId, prompt, agentId, model, broadcast, signal } = params;
  const definition = requireCliAgent(agentId);
  const session = sessions.get(cwd, sessionId);
  const useYolo = currentConfig.yoloMode === true;
  const startedAt = Date.now();
  // Claude Code is routed through Alisa when this project turned it on, or
  // when every agent goes through one gateway (Settings → Providers); so are
  // Codex and OpenCode then. The variables and flags go to this one child
  // process; nothing global is changed.
  const claudeRoute = definition.id === 'claude' ? integrations.claudeEnv(workspace) : null;
  const agentRoute = definition.id === 'claude' ? null : integrations.agentLaunch(definition.id, providerKey);
  const routedModel = claudeRoute?.ANTHROPIC_MODEL ?? (agentRoute ? `${agentRoute.provider} · ${agentRoute.model}` : undefined);

  const taskState: TaskStateEvent = {
    type: 'task_state',
    sessionId: session.id,
    status: 'thinking',
    detail: routedModel ? `Starting ${definition.label} via Alisa → ${routedModel}` : `Starting ${definition.label}`,
    model: model || routedModel || definition.label,
    mode: 'code',
    startedAt,
    yolo: useYolo,
    runId: params.runId,
  };
  activeTaskStates.set(params.runId, { workspace, state: taskState });
  broadcast(taskState);

  const userMessage = {
    id: `msg_user_${Date.now()}`,
    role: 'user' as const,
    content: prompt,
    timestamp: Date.now(),
    metadata: { cliAgent: definition.id },
  };
  session.messages.push(userMessage);
  sessions.save(session);
  broadcast({ type: 'message_added', message: userMessage });

  let stdoutBuffer = '';
  let stderrBuffer = '';
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = (immediate = false) => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
    const emit = () => {
      if (stdoutBuffer) {
        broadcast({ type: 'cli_agent_output', runId: params.runId, worktreeId: undefined, stream: 'stdout', data: stdoutBuffer });
        stdoutBuffer = '';
      }
      if (stderrBuffer) {
        broadcast({ type: 'cli_agent_output', runId: params.runId, stream: 'stderr', data: stderrBuffer });
        stderrBuffer = '';
      }
    };
    if (immediate) { emit(); return; }
    // Batch chunks so a fast CLI cannot flood the socket frame by frame.
    flushTimer = setTimeout(emit, 60);
    flushTimer.unref?.();
  };

  try {
    const result = await cliRunner.run({
      agentId,
      cwd,
      prompt,
      // An explicit --model still wins; otherwise a routed Claude Code uses
      // ANTHROPIC_MODEL from the project's routing. Routed OpenCode needs the
      // gateway's provider prefix on it.
      model: agentRoute && definition.id === 'opencode' ? routedOpenCodeModel(model) : model,
      yolo: useYolo,
      envPatch: claudeRoute ?? agentRoute?.env ?? null,
      // Plugins (Claude Code) or the gateway (Codex), for this process only.
      extraArgs: definition.id === 'claude' ? integrations.claudePluginArgs(workspace) : agentRoute?.args,
      signal,
      callbacks: {
        onOutput: (chunk, stream) => {
          if (stream === 'stdout') stdoutBuffer += chunk;
          else stderrBuffer += chunk;
          flush();
          if (signal.aborted) return;
          taskState.status = 'acting';
          taskState.detail = `${definition.label} is working`;
          activeTaskStates.set(params.runId, { workspace, state: taskState });
        },
      },
    });
    flush(true);

    const transcript = result.transcript.trim();
    const finalStatus: AgentStatus = result.exitCode === 0 ? 'done' : 'error';
    const detail = signal.aborted
      ? 'Cancelled'
      : result.exitCode === 0
        ? (truncatedLabel(result.truncated, `${definition.label} finished${useYolo ? ' (YOLO)' : ''}`))
        : `${definition.label} exited with code ${result.exitCode ?? 'unknown'}`;

    session.messages.push({
      id: `msg_cli_${Date.now()}`,
      role: 'assistant',
      content: transcript || detail,
      timestamp: Date.now(),
      metadata: { model: routedModel ? `${definition.label} → ${routedModel}` : definition.label, cliAgent: definition.id, error: finalStatus === 'error' },
    });
    sessions.save(session);
    broadcast({ type: 'message_added', message: session.messages.at(-1)! });

    taskState.status = finalStatus;
    taskState.detail = detail;
    activeTaskStates.delete(params.runId);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const completedAt = Date.now();
    session.lastRun = { status: finalStatus, detail, durationMs, completedAt };
    sessions.save(session);
    broadcast({ type: 'session_saved', sessionId: session.id, status: finalStatus, detail, durationMs, completedAt });

    return { status: mapAgentStatusToRunStatus(finalStatus), detail };
  } catch (err: any) {
    flush(true);
    const message = err?.message || 'CLI agent failed';
    broadcast({ type: 'error', message });
    broadcast({ type: 'status_change', status: 'error', detail: message });
    session.messages.push({
      id: `msg_cli_${Date.now()}`,
      role: 'assistant',
      content: message,
      timestamp: Date.now(),
      metadata: { model: definition.label, error: true },
    });
    sessions.save(session);
    activeTaskStates.delete(params.runId);
    return { status: signal.aborted ? 'cancelled' : 'error', detail: message };
  }
}

function truncatedLabel(truncated: boolean, fallback: string): string {
  return truncated ? `${fallback} (output truncated)` : fallback;
}

/**
 * The Super Agent.
 *
 * One agent whose tools include delegating work to other agents and running the
 * project's checks. All git and process knowledge stays in `CoordinatorService`.
 */
const coordinators = new Map<string, CoordinatorService>();

function coordinatorFor(workspace: string): CoordinatorService {
  const existing = coordinators.get(workspace);
  if (existing) return existing;
  const coordinator = new CoordinatorService({
    workspace,
    worktrees,
    availableSlots: () => Math.max(0, orchestrator.capacity - orchestrator.activeCount),
    startWorker: request => {
      const worktree = worktrees.get(request.worktreeId);
      if (!worktree) throw new Error('Worker checkout no longer exists');
      const cwd = worktree.path;
      const sessionId = sessions.get(cwd).id;
      const model = request.model?.trim() || currentConfig.model;
      const { run, finished } = orchestrator.start({
        workspace,
        cwd,
        sessionId,
        prompt: request.prompt,
        model,
        mode: 'code',
        engine: request.engine,
        label: request.title,
        worktreeId: request.worktreeId,
        swarm: false,
        runner: context => (request.engine === 'cli'
          ? executeCliTask({
            runId: context.runId,
            signal: context.signal,
            workspace,
            cwd,
            sessionId,
            prompt: request.prompt,
            agentId: request.cliAgentId ?? '',
            model: request.model,
            broadcast: workspaceRunEvents(workspace, request.worktreeId, context.runId, true),
          })
          : executeSessionTask({
            runId: context.runId,
            signal: context.signal,
            workspace,
            cwd,
            sessionId,
            prompt: request.prompt,
            mode: 'code',
            model,
            swarm: false,
            skills: [],
            maxSupervisorRounds: 0,
            broadcast: workspaceRunEvents(workspace, request.worktreeId, context.runId, true),
          })),
      });
      return { runId: run.id, finished: finished.then(() => undefined) };
    },
    inspectRun: runId => {
      const snapshot = orchestrator.snapshot(runId) ?? orchestrator.recent().find(run => run.id === runId);
      if (!snapshot) return undefined;
      const status = snapshot.status === 'done' ? 'done'
        : snapshot.status === 'error' ? 'error'
          : snapshot.status === 'cancelled' ? 'cancelled'
            : 'running';
      return { status, detail: snapshot.detail, startedAt: snapshot.startedAt, completedAt: snapshot.completedAt };
    },
    readRunSummary: runId => {
      const run = orchestrator.snapshot(runId) ?? orchestrator.recent().find(entry => entry.id === runId);
      if (!run) return '';
      return sessions.get(run.cwd, run.sessionId).messages.reverse()
        .find(message => message.role === 'assistant' && message.content.trim())?.content ?? run.detail;
    },
    onEvent: event => broadcastWorkspace(workspace, 'coordinator', event),
  });
  coordinators.set(workspace, coordinator);
  return coordinator;
}

// WebSocket Server
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024, verifyClient: ({ origin, req }: { origin: string; req: http.IncomingMessage }) => (!origin || trustedOrigins.has(origin)) && trustedHost(req.headers.host) });

wss.on('error', (err: any) => {
  if (err?.code === 'EADDRINUSE' || err?.message?.includes('in use')) {
    // Port in use will be handled by server.on('error')
    return;
  }
  console.error('WebSocket server error:', err);
});

wss.on('connection', (ws: WebSocket) => {
  let activeRunId: string | undefined;
  /**
   * Events are tagged with the run that produced them so the worktree workspace can
   * route each agent's stream to its own tab. Events without a run (approvals,
   * errors) pass through untouched.
   */
  const broadcast = (event: AgentEvent | SessionSavedEvent | TaskStateEvent | Record<string, any>) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const payload = (activeRunId && typeof event === 'object' && event !== null && !('runId' in event))
      ? { ...event, runId: activeRunId }
      : event;
    ws.send(JSON.stringify(payload));
  };
  // Runs outlive the socket, so every connected view sees orchestrator activity.
  const detachOrchestrator = orchestrator.attach(event => broadcast(event as Record<string, any>));
  let subscription: { workspace: string; channel: string } | undefined;
  const receiveWorkspace = (workspace: string, channel: string, event: Record<string, any>) => {
    if (subscription?.workspace === workspace && subscription.channel === channel) broadcast(event);
  };
  workspaceListeners.add(receiveWorkspace);
  ws.on('message', async (data) => {
    let msg: any;
    try {
      msg = JSON.parse(data.toString());
      if (msg.type === 'approval_response') { approvalResolvers.get(msg.resolveId)?.(msg.approved === true); return; }
      if (msg.type === 'abort_task') {
        const target = typeof msg.runId === 'string' ? msg.runId : activeRunId;
        if (target && orchestrator.snapshot(target)?.workspace === currentConfig.workspaceDir) {
          orchestrator.abort(target, 'Stopped by user');
        }
        return;
      }
      if (msg.type === 'orchestrator_request') {
        broadcast({ type: 'orchestrator_snapshot', runs: orchestrator.active() });
        return;
      }
      if (msg.type === 'subscribe_workspace_run') {
        const channel = msg.channel;
        if (typeof channel === 'string' && channel.length <= 120) {
          const workspace = currentConfig.workspaceDir;
          subscription = { workspace, channel };
          broadcast({ type: 'orchestrator_snapshot', runs: orchestrator.active() });
          for (const approval of workspaceApprovals.values()) {
            if (approval.workspace === workspace && (approval.channel === channel ||
              (channel === 'coordinator' && approval.event.coordinatorWorker))) broadcast(approval.event);
          }
          if (channel === 'main') {
            const session = sessions.get(workspace);
            const messages = session.messages.filter(message => message.role === 'user' || message.role === 'assistant').slice(-60);
            broadcast({ type: 'workspace_transcript', channel, messages, detail: session.lastRun?.detail });
          } else if (channel !== 'coordinator') {
            const record = worktrees.get(channel);
            if (!record) return;
            const { meta } = await worktrees.resolvePath(workspace, record.id);
            if (subscription?.workspace !== workspace || subscription.channel !== channel) return;
            const session = sessions.get(meta.path);
            const messages = session.messages.filter(message => message.role === 'user' || message.role === 'assistant').slice(-60);
            broadcast({ type: 'workspace_transcript', channel, messages, detail: session.lastRun?.detail });
          }
        }
        return;
      }
      // Integrated terminals are hosted by the Rust core (alisa-core terminal.rs)
      // and reached through Tauri commands, not this socket.
      if (msg.type === 'super_agent_start') {
        if (typeof msg.goal !== 'string' || !msg.goal.trim()) throw new Error('A goal is required to start the Super Agent');
        if (orchestrator.isWorkspaceBusy(currentConfig.workspaceDir)) throw new Error('A task is already running in this workspace');
        const goal = msg.goal.trim();
        const workspace = currentConfig.workspaceDir;
        const model = typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim() : currentConfig.model;
        if (!model || model.length > 240) throw new Error('Model must be a non-empty identifier');
        const session = sessions.get(workspace, msg.sessionId);
        const useYolo = currentConfig.yoloMode === true;
        subscription = { workspace, channel: 'coordinator' };
        const contextWindow = contextWindowForModel(currentConfig.activeProviderId, model);
        const startedAt = Date.now();
        let taskState: TaskStateEvent = {
          type: 'task_state',
          sessionId: session.id,
          status: 'thinking',
          detail: 'Starting the Super Agent',
          model,
          mode: 'code',
          startedAt,
          yolo: useYolo,
          swarm: false,
        };
        const { run, finished } = orchestrator.start({
          workspace,
          cwd: workspace,
          sessionId: session.id,
          prompt: goal,
          model,
          mode: 'code',
          engine: 'alisa',
          label: 'Super Agent',
          coordinator: true,
          swarm: false,
          exclusiveWorkspace: true,
          runner: async context => {
            const publish = workspaceRunEvents(workspace, 'coordinator', context.runId);
            publish(taskState);
            const agents = await detectCliAgents({ cwd: workspace, includeVersions: false, verifyYolo: false });
            const result = await runSuperAgent({
              cwd: workspace,
              sessionId: session.id,
              goal,
              coordinator: coordinatorFor(workspace),
              signal: context.signal,
              stopWorker: id => { orchestrator.abort(id, 'Coordinator stopped'); },
              requestApproval: createApprovalRequester(publish, context.runId),
              workspace,
              maxParallel: Math.max(0, orchestrator.capacity - 1),
              cliAgents: agents.filter(agent => agent.installed).map(agent => ({ id: agent.id, label: agent.label })),
              autoApprove: useYolo,
              llmConfig: { ...currentConfig, model, fallbackModels: fallbackModelsFor(model) },
              pluginSkills: integrations.pluginSkills(workspace),
              alwaysOnRules: integrations.alwaysOnRules(workspace),
              contextWindow,
              maxIterations: typeof msg.maxIterations === 'number' ? msg.maxIterations : 80,
              sessionGoal: session.goal,
              onEvent: event => {
                if (event.type === 'status_change') {
                  taskState = { ...taskState, status: event.status, detail: event.detail || taskState.detail };
                  context.update('running', taskState.detail ?? 'Super Agent running');
                }
                publish(event);
              },
            });

            const durationMs = Math.max(0, Date.now() - startedAt);
            const completedAt = Date.now();
            const status: AgentStatus = result.status === 'done' ? 'done' : result.status === 'cancelled' ? 'idle' : 'error';
            const detail = result.status === 'done'
              ? `Super Agent finished after ${result.workersStarted} worker${result.workersStarted === 1 ? '' : 's'}`
              : result.detail;

            session.messages.push(
              { id: crypto.randomUUID(), role: 'user', content: goal, timestamp: startedAt },
              ...result.messages.filter(message => message.role === 'assistant' && message.content.trim() && !message.tool_calls?.length),
            );
            session.lastRun = { status, detail, durationMs, completedAt };
            sessions.save(session);
            publish({ type: 'session_saved', sessionId: session.id, status, detail, durationMs, completedAt });
            return { status: result.status === 'done' ? 'done' : result.status === 'cancelled' ? 'cancelled' : 'error', detail };
          },
        });
        activeRunId = run.id;
        finished.then(() => { if (activeRunId === run.id) activeRunId = undefined; },
          () => { if (activeRunId === run.id) activeRunId = undefined; });
        return;
      }
      if (msg.type !== 'start_task') return;
      if (typeof msg.prompt !== 'string' || !msg.prompt.trim()) throw new Error('Prompt is required');
      const workspace = currentConfig.workspaceDir;
      const supportedModes = new Set<AgentMode>(['ask', 'plan', 'code', 'auto']);
      const requestedModel = typeof msg.model === 'string' && msg.model.trim()
        ? msg.model.trim()
        : currentConfig.model;
      if (!requestedModel || requestedModel.length > 240) throw new Error('Model must be a non-empty identifier');
      const skillNames = Array.isArray(msg.skills) ? msg.skills.filter((value: unknown) => typeof value === 'string') : [];
      const prompt = msg.prompt.trim();

      // A worktree id routes the run into that isolated checkout. Without one the
      // run stays on the main workspace and keeps the legacy single-flight rule.
      let cwd = workspace;
      let worktreeId: string | undefined;
      let label = 'Main workspace';
      if (typeof msg.worktreeId === 'string' && msg.worktreeId.trim()) {
        const resolved = await worktrees.resolvePath(workspace, msg.worktreeId.trim());
        cwd = resolved.meta.path;
        worktreeId = resolved.meta.id;
        label = resolved.meta.title;
      }
      const session = sessions.get(cwd, worktreeId ? undefined : msg.sessionId);
      const mode: AgentMode = supportedModes.has(msg.mode) ? msg.mode : (session.mode || 'code');

      const useSwarm = msg.swarm === true;
      const useCliEngine = msg.engine === 'cli';
      const taskEvents = (runId: string): TaskBroadcast => {
        const channel = worktreeId ?? 'main';
        const publish = workspaceRunEvents(workspace, channel, runId);
        return event => {
          if (subscription?.workspace !== workspace || subscription.channel !== channel) broadcast({ ...event, runId });
          publish(event);
        };
      };
      const { run, finished } = orchestrator.start({
        workspace,
        cwd,
        sessionId: session.id,
        prompt,
        model: useCliEngine ? (typeof msg.cliModel === 'string' ? msg.cliModel : '') : requestedModel,
        mode,
        engine: useCliEngine ? 'cli' : 'alisa',
        label,
        worktreeId,
        swarm: useSwarm,
        exclusiveWorkspace: !worktreeId,
        runner: context => (useCliEngine
          ? executeCliTask({
            runId: context.runId,
            signal: context.signal,
            workspace,
            cwd,
            sessionId: session.id,
            prompt,
            agentId: typeof msg.cliAgentId === 'string' ? msg.cliAgentId : '',
            model: typeof msg.cliModel === 'string' ? msg.cliModel : undefined,
            broadcast: taskEvents(context.runId),
          })
          : executeSessionTask({
            runId: context.runId,
            signal: context.signal,
            workspace,
            cwd,
            sessionId: session.id,
            prompt,
            mode,
            model: requestedModel,
            swarm: useSwarm,
            skills: skillNames,
            maxSupervisorRounds: typeof msg.maxSupervisorRounds === 'number' ? msg.maxSupervisorRounds : undefined,
            broadcast: taskEvents(context.runId),
          })),
      });
      activeRunId = run.id;
      finished.then(() => {
        if (activeRunId === run.id) activeRunId = undefined;
      }, () => {
        if (activeRunId === run.id) activeRunId = undefined;
      });
      return;
    } catch (err: any) {
      broadcast({ type: 'error', message: err.message || 'Task failed', runId: undefined });
    }
  });
  ws.on('close', () => {
    detachOrchestrator();
    workspaceListeners.delete(receiveWorkspace);
    // Runs deliberately outlive the socket so an agent keeps working when the UI
    // reloads; the dashboard reattaches to the orchestrator on reconnect.
  });
  const activeTask = latestTaskStateForWorkspace(currentConfig.workspaceDir);
  if (activeTask) broadcast(activeTask);
  else broadcast({ type: 'status_change', status: 'idle', detail: 'Backend connected' });
});

server.on('error', (err: any) => {
  if (err?.code === 'EADDRINUSE' || err?.message?.includes('in use') || err?.message?.includes('EADDRINUSE')) {
    console.warn(`[WARN] Port ${PORT} is already in use. Project Alisa Studio backend may already be running.`);
    process.exit(1);
  } else {
    console.error('[ERROR] Server error:', err);
    process.exit(1);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Alisa Studio] Backend running on http://127.0.0.1:${PORT}`);
  console.log(`[Workspace] Active: ${currentConfig.workspaceDir}`);
});
