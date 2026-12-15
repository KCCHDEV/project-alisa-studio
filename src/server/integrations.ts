import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { validCopyPattern } from './worktree-setup.ts';

/**
 * Reader for `.alisa-bridge.json`, the hand-off file the Rust core
 * (`src-tauri/crates/alisa-core/src/service.rs`) rewrites whenever a project's
 * Claude Code routing or runtime changes.
 *
 * The Bun backend never computes routing itself. It only applies what Rust
 * published, and only to processes it spawns for that project, so a `claude`
 * started anywhere else on the machine is untouched.
 */

export const HANDOFF_FILE = '.alisa-bridge.json';

export type RuntimeKind = 'local' | 'docker' | 'podman' | 'wsl';

export interface ClaudeHandoff {
  mode: 'translate' | 'direct';
  model: string;
  smallModel: string;
  env: Record<string, string>;
  unsetEnv: string[];
}

export interface RuntimeHandoff {
  kind: RuntimeKind;
  engine?: string | null;
  container?: string | null;
  mountPath?: string | null;
  image?: string | null;
  distro?: string | null;
  agentCommands: boolean;
}

/** A plugin from Alisa's store that the project enabled, or one that comes with Alisa. */
export interface PluginHandoff {
  name: string;
  /** Plugin folder, for `claude --plugin-dir`. */
  dir: string;
  /** Its skill folders, for Alisa's own agent. */
  skillDirs: string[];
  runsCode: boolean;
  /** `pluginDigest` of the approved files. */
  digest?: string;
  /** A bundled plugin's skill folder whose rules apply to every task. */
  alwaysSkill?: string;
}

const PLUGIN_MAX_FILES = 5000;
const PLUGIN_MAX_BYTES = 64 * 1024 * 1024;

interface PluginFile { rel: string; size: number; mtimeMs: number; ctimeMs: number }

/** Files of a plugin folder (`/` paths, sorted by UTF-8 bytes); throws on a link or past the limits. */
function pluginFiles(root: string): PluginFile[] {
  const files: PluginFile[] = [];
  let bytes = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`${full} is a link`);
      if (stat.isDirectory()) {
        // Python writes these next to a plugin's own scripts when they run.
        if (entry.name !== '__pycache__') stack.push(full);
      } else if (stat.isFile()) {
        bytes += stat.size;
        files.push({ rel: path.relative(root, full).split(path.sep).join('/'), size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
        if (files.length > PLUGIN_MAX_FILES || bytes > PLUGIN_MAX_BYTES) throw new Error(`${root} is too large`);
      }
    }
  }
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
}

/**
 * SHA-256 over a plugin folder, identical to `folder_digest` in the Rust core:
 * per file, its path, a 0 byte, its size as a little-endian u64, then its bytes.
 */
export function pluginDigest(root: string): string {
  return digestFiles(root, pluginFiles(root));
}

function digestFiles(root: string, files: PluginFile[]): string {
  const hash = createHash('sha256');
  for (const file of files) {
    const data = fs.readFileSync(path.join(root, file.rel));
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(data.length));
    hash.update(Buffer.from(file.rel));
    hash.update(Buffer.from([0]));
    hash.update(size);
    hash.update(data);
  }
  return hash.digest('hex');
}

const digestCache = new Map<string, { stamp: string; digest: string }>();

/**
 * `pluginDigest`, read again only after a file was added, removed, resized or
 * modified: a bundled plugin of 30 MB is checked before every spawn.
 */
export function cachedPluginDigest(root: string): string {
  const files = pluginFiles(root);
  // ctime too: unlike mtime it cannot be set back after an edit.
  const stamp = createHash('sha1').update(files.map(file => `${file.rel}\0${file.size}\0${file.mtimeMs}\0${file.ctimeMs}`).join('\n')).digest('hex');
  const cached = digestCache.get(root);
  if (cached?.stamp === stamp) return cached.digest;
  const digest = digestFiles(root, files);
  digestCache.set(root, { stamp, digest });
  return digest;
}

const PLUGIN_CODE_FIELDS = ['hooks', 'mcpServers', 'lspServers', 'monitors', 'modules', 'workflows', 'wasm'];

/** Whether a plugin folder, as it is now, has hooks, servers or programs that Claude Code would run. */
export function pluginRunsCodeNow(root: string): boolean {
  pluginFiles(root);
  if (['hooks/hooks.json', '.mcp.json', '.lsp.json'].some(file => fs.existsSync(path.join(root, file)))) return true;
  const bin = path.join(root, 'bin');
  if (fs.existsSync(bin) && fs.readdirSync(bin, { withFileTypes: true }).some(entry => !entry.isDirectory())) return true;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8').replace(/^\uFEFF/, ''));
  return PLUGIN_CODE_FIELDS.some(field => manifest[field] !== undefined);
}

/**
 * Same rule as the Rust core's `loadable`: a plugin that runs code must still
 * hold exactly the approved files; an instruction-only one must still run nothing.
 */
export function pluginLoadable(plugin: PluginHandoff): boolean {
  try {
    if (plugin.runsCode) return typeof plugin.digest === 'string' && cachedPluginDigest(plugin.dir) === plugin.digest;
    return !pluginRunsCodeNow(plugin.dir);
  } catch {
    return false;
  }
}

export interface ProjectHandoff {
  path: string;
  claudeCode?: ClaudeHandoff | null;
  claudeCodeError?: string | null;
  runtime: RuntimeHandoff;
  plugins?: PluginHandoff[];
  /** Files copied from the project into each new worktree (Settings → Worktrees). */
  copyFiles?: string[];
}

/** Arguments and variables for one routed agent process; the spawner adds the key. */
export interface AgentLaunchHandoff {
  args: string[];
  env: Record<string, string>;
}

/** Agents-wide routing (Settings → Providers), published by the Rust core. */
export interface AgentsHandoff {
  provider: string;
  /** Provider profile whose key goes into `keyVar`; the hand-off never holds it. */
  providerId: string;
  keyVar: string;
  model: string;
  /** Claude Code in a project without routing of its own. */
  claudeCode?: ClaudeHandoff | null;
  codex?: AgentLaunchHandoff | null;
  opencode?: AgentLaunchHandoff | null;
  error?: string | null;
}

export interface Handoff {
  version: number;
  pid: number;
  bridgeUrl?: string | null;
  bridgeError?: string | null;
  updatedAt: number;
  projects: Record<string, ProjectHandoff>;
  /** Plugins that come with Alisa: every project loads them. */
  plugins?: PluginHandoff[];
  agents?: AgentsHandoff | null;
}

/** OpenCode's provider id for the routed gateway (alisa-core `routing::PROVIDER_ID`). */
export const ROUTED_PROVIDER = 'alisa';

/**
 * A model asked for explicitly, for a routed OpenCode run: OpenCode splits
 * `provider/model` at the first slash, so `auto/best-coding` must become
 * `alisa/auto/best-coding`.
 */
export function routedOpenCodeModel(model: string | undefined): string | undefined {
  const value = model?.trim();
  if (!value) return undefined;
  return value.startsWith(`${ROUTED_PROVIDER}/`) ? value : `${ROUTED_PROVIDER}/${value}`;
}

/** Text of a SKILL.md without its front matter. */
function skillBody(text: string): string {
  const body = text.replace(/^﻿/, '');
  const match = body.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return (match ? body.slice(match[0].length) : body).trim();
}

/** Environment patch: a value of `undefined` removes the variable. */
export type EnvPatch = Record<string, string | undefined>;

export interface ExecPlan {
  command: string;
  args: string[];
  /** Host working directory for the spawned client process. */
  cwd?: string;
  label: string;
}

/**
 * Same rules as `project_key_for` in `alisa-core/src/config.rs`; the two must
 * change together.
 */
export function projectKey(value: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === 'win32';
  let key = value.trim();
  if (windows) key = key.replace(/\//g, '\\').toLowerCase();
  const separator = windows ? '\\' : '/';
  while (key.length > 1 && key.endsWith(separator)) {
    const without = key.slice(0, -1);
    if (windows && without.length === 2 && without.endsWith(':')) break;
    key = without;
  }
  return key;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means it exists but belongs to someone else.
    return error?.code === 'EPERM';
  }
}

export class IntegrationsReader {
  private cache?: { mtimeMs: number; size: number; value: Handoff | null };

  constructor(private readonly configDir: string, private readonly isAlive: (pid: number) => boolean = processAlive) {}

  get file(): string {
    return path.join(this.configDir, HANDOFF_FILE);
  }

  /** The current hand-off, or null when the Rust core is not running. */
  read(): Handoff | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.file);
    } catch {
      this.cache = undefined;
      return null;
    }
    if (this.cache && this.cache.mtimeMs === stat.mtimeMs && this.cache.size === stat.size) return this.cache.value;
    let value: Handoff | null = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') value = parsed as Handoff;
    } catch {
      value = null;
    }
    this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, value };
    return value;
  }

  /** True when the Rust process that wrote the file is still running. */
  coreAlive(handoff = this.read()): boolean {
    return Boolean(handoff && this.isAlive(handoff.pid));
  }

  project(workspace: string): ProjectHandoff | null {
    const handoff = this.read();
    if (!handoff) return null;
    return handoff.projects[projectKey(workspace)] ?? null;
  }

  /**
   * Environment patch that routes Claude Code for this project, or null when the
   * project is not routed. Translate mode needs the Rust bridge to be alive;
   * otherwise Claude Code would point at a dead port, so nothing is injected.
   */
  claudeEnv(workspace: string): EnvPatch | null {
    const handoff = this.read();
    const project = handoff?.projects[projectKey(workspace)];
    // The project's own routing, else the agents-wide one.
    const claude = project?.claudeCode ?? handoff?.agents?.claudeCode;
    if (!handoff || !claude || !claude.env || !Object.keys(claude.env).length) return null;
    if (claude.mode === 'translate' && !this.coreAlive(handoff)) return null;
    const patch: EnvPatch = {};
    for (const name of claude.unsetEnv || []) patch[name] = undefined;
    for (const [name, value] of Object.entries(claude.env)) {
      if (typeof value === 'string') patch[name] = value;
    }
    return patch;
  }

  /**
   * Enabled plugins for this project. The hand-off is a snapshot, so each
   * folder is checked again here: gone, or changed in a way that needs the
   * user's review, means it is left out.
   */
  plugins(workspace: string): PluginHandoff[] {
    const bundled = this.read()?.plugins;
    const own = this.project(workspace)?.plugins;
    const seen = new Set<string>();
    return [...(Array.isArray(bundled) ? bundled : []), ...(Array.isArray(own) ? own : [])].filter(plugin => {
      if (!plugin || typeof plugin.dir !== 'string' || typeof plugin.name !== 'string' || seen.has(plugin.name)) return false;
      seen.add(plugin.name);
      return fs.existsSync(plugin.dir) && pluginLoadable(plugin);
    });
  }

  /**
   * Rules of the bundled plugins that apply to every task of Alisa's own
   * agent (what their session-start hooks give Claude Code), read from the
   * plugin folder each time so an update is picked up.
   */
  alwaysOnRules(workspace: string): { name: string; content: string }[] {
    const rules: { name: string; content: string }[] = [];
    for (const plugin of this.plugins(workspace)) {
      if (typeof plugin.alwaysSkill !== 'string' || !isInside(plugin.dir, plugin.alwaysSkill)) continue;
      try {
        const file = path.join(plugin.alwaysSkill, 'SKILL.md');
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 128_000) continue;
        const content = skillBody(fs.readFileSync(file, 'utf8'));
        if (content) rules.push({ name: `${plugin.name}:${path.basename(plugin.alwaysSkill)}`, content });
      } catch { /* A plugin being reinstalled adds nothing this time. */ }
    }
    return rules;
  }

  /**
   * How to start Codex or OpenCode under the agents-wide routing: arguments to
   * put before the agent's own and variables for that one process, with the
   * gateway key from Alisa's provider profile. Null when not routed.
   */
  agentLaunch(agent: string, keyFor: (providerId: string) => string | undefined): { args: string[]; env: EnvPatch; provider: string; model: string } | null {
    const agents = this.read()?.agents;
    // The core leaves an agent's launch out when the gateway cannot be used;
    // `error` may be about Claude Code alone.
    if (!agents || !agents.providerId) return null;
    const launch = agent === 'codex' ? agents.codex : agent === 'opencode' ? agents.opencode : null;
    if (!launch) return null;
    const env: EnvPatch = { ...launch.env, [agents.keyVar || 'OMNIROUTE_API_KEY']: keyFor(agents.providerId)?.trim() || 'alisa-local' };
    return { args: Array.isArray(launch.args) ? launch.args.filter(arg => typeof arg === 'string') : [], env, provider: agents.provider, model: agents.model };
  }

  /** `--plugin-dir` arguments for a Claude Code process in this project. */
  claudePluginArgs(workspace: string): string[] {
    return this.plugins(workspace).flatMap(plugin => ['--plugin-dir', plugin.dir]);
  }

  /** Plugin skill folders for Alisa's own agent. */
  pluginSkills(workspace: string): { plugin: string; dir: string }[] {
    return this.plugins(workspace).flatMap(plugin => (Array.isArray(plugin.skillDirs) ? plugin.skillDirs : []).map(dir => ({ plugin: plugin.name, dir })));
  }

  /** Files to copy into a new worktree of this project. */
  copyFiles(workspace: string): string[] {
    const list = this.project(workspace)?.copyFiles;
    return Array.isArray(list) ? list.filter(item => typeof item === 'string' && validCopyPattern(item)) : [];
  }

  /** Short public summary for the UI (no tokens or keys). */
  summary(workspace: string) {
    const handoff = this.read();
    const project = handoff?.projects[projectKey(workspace)] ?? null;
    const alive = this.coreAlive(handoff);
    return {
      coreRunning: alive,
      bridgeUrl: alive ? handoff?.bridgeUrl ?? null : null,
      bridgeError: handoff?.bridgeError ?? null,
      claudeCode: project?.claudeCode
        ? { routed: Boolean(this.claudeEnv(workspace)), mode: project.claudeCode.mode, model: project.claudeCode.model, smallModel: project.claudeCode.smallModel }
        : null,
      claudeCodeError: project?.claudeCodeError ?? null,
      runtime: project?.runtime ?? { kind: 'local' as RuntimeKind, agentCommands: false },
      plugins: this.plugins(workspace).map(plugin => ({ name: plugin.name, runsCode: plugin.runsCode, ...(typeof plugin.alwaysSkill === 'string' ? { alwaysOn: true } : {}) })),
      agents: handoff?.agents
        ? { provider: handoff.agents.provider, model: handoff.agents.model, error: handoff.agents.error ?? null, claude: Boolean(handoff.agents.claudeCode), codex: Boolean(handoff.agents.codex), opencode: Boolean(handoff.agents.opencode) }
        : null,
    };
  }
}

/** Apply a patch on top of an environment, removing `undefined` entries. */
export function applyEnvPatch(base: NodeJS.ProcessEnv, patch?: EnvPatch | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (!patch) return env;
  for (const [name, value] of Object.entries(patch)) {
    if (value === undefined) {
      // Windows env names are case-insensitive.
      for (const existing of Object.keys(env)) {
        if (existing === name || (process.platform === 'win32' && existing.toUpperCase() === name.toUpperCase())) delete env[existing];
      }
    } else {
      env[name] = value;
    }
  }
  return env;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Path of a host folder inside the sandbox mount, or null when it is outside the project. */
export function containerPath(workspace: string, hostDir: string, mountPath = '/workspace'): string | null {
  if (!isInside(workspace, hostDir)) return null;
  const relative = path.relative(path.resolve(workspace), path.resolve(hostDir)).split(path.sep).filter(Boolean).join('/');
  return relative ? `${mountPath}/${relative}` : mountPath;
}

/**
 * How to run one command for this project's runtime, or null to run it on the
 * host. Folders outside the project (for example agent worktrees) cannot be
 * seen by the sandbox and run on the host.
 */
export function runtimeExecPlan(workspace: string, runtime: RuntimeHandoff | undefined | null, hostDir: string, command: string): ExecPlan | null {
  if (!runtime || runtime.kind === 'local') return null;
  if ((runtime.kind === 'docker' || runtime.kind === 'podman') && runtime.engine && runtime.container) {
    const workdir = containerPath(workspace, hostDir, runtime.mountPath || '/workspace');
    if (!workdir) return null;
    return {
      command: runtime.engine,
      args: ['exec', '--interactive', '--workdir', workdir, runtime.container, 'sh', '-lc', command],
      label: `${runtime.engine}:${runtime.container}`,
    };
  }
  if (runtime.kind === 'wsl' && runtime.distro && process.platform === 'win32') {
    if (!isInside(workspace, hostDir)) return null;
    return {
      command: 'wsl.exe',
      args: ['-d', runtime.distro, '--cd', hostDir, '--exec', 'bash', '-lc', command],
      label: `wsl:${runtime.distro}`,
    };
  }
  return null;
}
