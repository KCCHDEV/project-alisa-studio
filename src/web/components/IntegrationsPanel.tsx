import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Box,
  Check,
  CircleAlert,
  CircleCheck,
  Container,
  Copy,
  Cpu,
  ExternalLink,
  FolderGit2,
  Gauge,
  Info,
  Loader2,
  Play,
  Plug,
  RefreshCcw,
  Route,
  Save,
  Server,
  Square,
  Trash2,
  Wifi,
} from 'lucide-react';
import {
  coreApi,
  coreAvailable,
  type BridgeMode,
  type CoreStatus,
  type PingResult,
  type ProjectSettings,
  type ProjectView,
  type RuntimeKind,
  type RuntimeReport,
  type SandboxStatus,
  type UsageTotals,
  type UsageView,
  type WorktreeSetup,
} from '../core-api';

export type IntegrationsSection = 'claude' | 'runtime' | 'worktrees';

/** Same rules as `validCopyPattern` (server) and `valid_copy_pattern` (Rust). */
export function copyPatternProblem(pattern: string): string | null {
  const value = pattern.trim();
  if (!value) return null;
  if (value.length > 200 || /[\u0000-\u001f\u007f\\:[\]{}"<>|]/.test(value)) return 'use / between folders, and no drive letters or special characters';
  if (value.startsWith('/') || value.startsWith('~')) return 'must be inside the project';
  const parts = value.split('/');
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.' || part === '..') return 'must be inside the project (no .. or empty parts)';
    if (part.toLowerCase() === '.git') return 'the .git folder is never copied';
    if (part.includes('**')) return '** is not supported';
    if (index < parts.length - 1 && /[*?]/.test(part)) return '* and ? only in the file name';
  }
  return null;
}

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(value);
}

function UsageTile(props: { label: string; totals: UsageTotals }) {
  const { label, totals } = props;
  return (
    <div className="rounded-xl border border-white/[0.07] bg-black/15 px-3 py-2">
      <div className="text-[10px] uppercase tracking-[0.15em] text-slate-600">{label}</div>
      <div className="mt-1 text-sm font-semibold text-slate-100">{compact(totals.inputTokens + totals.outputTokens)} <span className="text-[10px] font-normal text-slate-500">tokens</span></div>
      <div className="mt-0.5 text-[10px] text-slate-500">{totals.requests} turn{totals.requests === 1 ? '' : 's'} · {compact(totals.inputTokens)} in / {compact(totals.outputTokens)} out{totals.errors ? <span className="text-rose-300"> · {totals.errors} failed</span> : null}</div>
    </div>
  );
}

/** Token counts of this project's Claude Code turns through the bridge. Counts only: no prompts are kept. */
function UsagePanel(props: { workspaceDir: string; refreshKey: number }) {
  const { workspaceDir, refreshKey } = props;
  const [usage, setUsage] = useState<UsageView | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setUsage(await coreApi.usage(workspaceDir));
      setError('');
    } catch (loadError) {
      setError(errorText(loadError));
    } finally {
      setLoading(false);
    }
  }, [workspaceDir]);
  useEffect(() => { void load(); }, [load, refreshKey]);
  const clear = async () => {
    if (!window.confirm('Clear the usage counts kept for this project? This cannot be undone.')) return;
    try {
      await coreApi.usageClear(workspaceDir);
      await load();
    } catch (clearError) {
      setError(errorText(clearError));
    }
  };
  return (
    <div className="space-y-2.5 rounded-xl border border-white/[0.07] bg-black/10 p-3" data-usage-panel>
      <div className="flex items-center gap-2">
        <Gauge className="h-3.5 w-3.5 text-sky-200" />
        <span className="text-xs font-medium text-slate-200">Usage through the bridge</span>
        <span className="text-[10px] text-slate-600">this project · counts only, no prompts are kept</span>
        <button type="button" onClick={() => void load()} disabled={loading} className="ml-auto rounded-lg p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200" title="Refresh"><RefreshCcw className={'h-3 w-3 ' + (loading ? 'alisa-spinner' : '')} /></button>
        <button type="button" onClick={() => void clear()} disabled={!usage?.last30Days.requests} className="rounded-lg p-1 text-slate-500 hover:bg-white/[0.06] hover:text-rose-200 disabled:opacity-30" title="Clear these counts"><Trash2 className="h-3 w-3" /></button>
      </div>
      {error && <div className="text-[10px] text-rose-200">{error}</div>}
      {usage && (
        <>
          <div className="grid gap-2 sm:grid-cols-3">
            <UsageTile label="Today" totals={usage.today} />
            <UsageTile label="7 days" totals={usage.last7Days} />
            <UsageTile label="30 days" totals={usage.last30Days} />
          </div>
          {usage.byModel.length > 0 && (
            <table className="w-full text-[10px]">
              <thead><tr className="text-left text-slate-600"><th className="py-1 font-normal">Model (30 days)</th><th className="py-1 text-right font-normal">Turns</th><th className="py-1 text-right font-normal">In</th><th className="py-1 text-right font-normal">Out</th><th className="py-1 text-right font-normal">Avg time</th></tr></thead>
              <tbody>
                {usage.byModel.map(model => (
                  <tr key={model.model} className="border-t border-white/[0.05] text-slate-300">
                    <td className="max-w-[14rem] truncate py-1 font-mono" title={model.model}>{model.model || '(none)'}</td>
                    <td className="py-1 text-right tabular-nums">{model.requests}</td>
                    <td className="py-1 text-right tabular-nums">{compact(model.inputTokens)}</td>
                    <td className="py-1 text-right tabular-nums">{compact(model.outputTokens)}</td>
                    <td className="py-1 text-right tabular-nums">{model.requests ? `${(model.latencyMs / model.requests / 1000).toFixed(1)}s` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {usage.recent.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-[10px] text-slate-500 hover:text-slate-300">Recent turns</summary>
              <div className="mt-1 space-y-0.5 font-mono text-[10px]">
                {usage.recent.slice(0, 12).map(turn => (
                  <div key={`${turn.at}-${turn.model}-${turn.inputTokens}`} className="flex items-center gap-2 text-slate-400" title={turn.error || undefined}>
                    <span className="shrink-0 text-slate-600">{new Date(turn.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    <span className="min-w-0 flex-1 truncate">{turn.model}</span>
                    <span className="shrink-0 tabular-nums">{compact(turn.inputTokens)}→{compact(turn.outputTokens)}{turn.estimated ? '~' : ''}</span>
                    <span className="shrink-0 tabular-nums text-slate-600">{(turn.latencyMs / 1000).toFixed(1)}s</span>
                    <span className={'shrink-0 rounded px-1 ' + (turn.status === 200 ? 'bg-emerald-300/10 text-emerald-300' : turn.status === 499 ? 'bg-white/[0.06] text-slate-400' : 'bg-rose-300/10 text-rose-300')}>{turn.status === 499 ? 'stopped' : turn.status}</span>
                  </div>
                ))}
              </div>
            </details>
          ) : <div className="text-[10px] text-slate-600">No Claude Code turns through the bridge yet.</div>}
        </>
      )}
    </div>
  );
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function Pill(props: { tone: 'ok' | 'warn' | 'off'; children: ReactNode }) {
  const tone = props.tone === 'ok'
    ? 'border-emerald-300/25 bg-emerald-300/10 text-emerald-200'
    : props.tone === 'warn'
      ? 'border-amber-300/25 bg-amber-300/10 text-amber-200'
      : 'border-white/10 bg-white/[0.04] text-slate-500';
  return <span className={'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] ' + tone}>{props.children}</span>;
}

function Field(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[10px] uppercase tracking-[0.15em] text-slate-600">{props.label}</span>
      {props.children}
      {props.hint && <span className="mt-1 block text-[10px] leading-4 text-slate-600">{props.hint}</span>}
    </label>
  );
}

type SetupStep = { text: string; copy?: string };
type SetupGuideInfo = { title: string; steps: SetupStep[] };

/** What to do when the chosen runtime is not ready on this machine. */
export function runtimeSetup(kind: RuntimeKind, report: RuntimeReport | null): SetupGuideInfo | null {
  if (!report || kind === 'local') return null;
  const desktop = report.platform === 'windows' || report.platform === 'macos';
  if (kind === 'docker') {
    if (report.docker.daemonRunning) return null;
    if (!report.docker.installed) {
      return {
        title: 'Docker is not installed',
        steps: [
          { text: desktop ? 'Install Docker Desktop from:' : 'Install Docker Engine from:', copy: 'https://docs.docker.com/get-started/get-docker/' },
          ...(report.platform === 'windows' ? [{ text: 'Docker Desktop runs on WSL 2; its installer offers to set that up.' }] : []),
          { text: 'Start Docker, then press Detect.' },
        ],
      };
    }
    return {
      title: 'Docker is installed, but its engine is not running',
      steps: desktop
        ? [{ text: 'Open Docker Desktop and wait until the engine is running.' }, { text: 'Then press Detect.' }]
        : [{ text: 'Start the engine:', copy: 'sudo systemctl start docker' }, { text: 'Then press Detect.' }],
    };
  }
  if (kind === 'podman') {
    if (report.podman.daemonRunning) return null;
    if (!report.podman.installed) {
      return {
        title: 'Podman is not installed',
        steps: [
          { text: 'Install Podman from:', copy: 'https://podman.io/docs/installation' },
          ...(desktop ? [{ text: 'Create its Linux machine:', copy: 'podman machine init' }, { text: 'Start it:', copy: 'podman machine start' }] : []),
          { text: 'Then press Detect.' },
        ],
      };
    }
    return {
      title: 'Podman is installed, but not ready',
      steps: desktop
        ? [{ text: 'Start its Linux machine:', copy: 'podman machine start' }, { text: 'Then press Detect.' }]
        : [{ text: 'Check that this works in a terminal:', copy: 'podman info' }, { text: 'Then press Detect.' }],
    };
  }
  if (!report.wsl.supported) return { title: 'WSL is only available on Windows', steps: [{ text: 'Use Docker or Podman on this system instead.' }] };
  if (report.wsl.installed && report.wsl.distros.length > 0) return null;
  return {
    title: report.wsl.installed ? 'WSL has no Linux distribution yet' : 'WSL is not set up on this PC',
    steps: [
      { text: 'Open PowerShell as administrator and run:', copy: 'wsl --install -d Ubuntu' },
      { text: 'Restart Windows if it asks, create the Linux user when Ubuntu opens, then press Detect.' },
    ],
  };
}

function SetupGuide(props: { guide: SetupGuideInfo }) {
  const [copied, setCopied] = useState('');
  const copy = (value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(value);
      window.setTimeout(() => setCopied(current => (current === value ? '' : current)), 1500);
    }).catch(() => undefined);
  };
  return (
    <div className="space-y-2 rounded-xl border border-amber-300/20 bg-amber-300/[0.05] p-3">
      <div className="flex items-center gap-2 text-xs font-medium text-amber-100"><CircleAlert className="h-3.5 w-3.5 shrink-0 text-amber-300" />{props.guide.title}</div>
      <ol className="list-decimal space-y-1.5 pl-5 text-[11px] leading-5 text-slate-300">
        {props.guide.steps.map(step => (
          <li key={step.text + (step.copy ?? '')}>
            {step.text}
            {step.copy && (
              <span className="mt-1 flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-md border border-white/[0.08] bg-black/30 px-2 py-1 font-mono text-[10px] text-slate-200" title={step.copy}>{step.copy}</code>
                <button type="button" onClick={() => copy(step.copy!)} className="flex shrink-0 items-center gap-1 rounded-md border border-white/10 px-2 py-1 text-[10px] text-slate-300 hover:bg-white/[0.06]">
                  {copied === step.copy ? <Check className="h-3 w-3 text-emerald-300" /> : <Copy className="h-3 w-3" />}{copied === step.copy ? 'Copied' : 'Copy'}
                </button>
              </span>
            )}
          </li>
        ))}
      </ol>
      <div className="text-[10px] leading-4 text-slate-500">Alisa does not install these for you. Until this is ready, the sandbox shell cannot start, and agent commands set to run here will fail; keep <span className="text-slate-300">This computer</span> selected in the meantime.</div>
    </div>
  );
}

function Toggle(props: { checked: boolean; onChange: (value: boolean) => void; label: string; detail?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
      className="flex w-full items-start gap-3 rounded-xl border border-white/[0.08] bg-black/15 px-3 py-2.5 text-left transition hover:bg-white/[0.04] disabled:opacity-40"
    >
      <span className={'mt-0.5 flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition ' + (props.checked ? 'bg-sky-300/80' : 'bg-white/10')}>
        <span className={'h-3 w-3 rounded-full bg-white transition ' + (props.checked ? 'translate-x-3' : '')} />
      </span>
      <span className="min-w-0">
        <span className="block text-xs text-slate-200">{props.label}</span>
        {props.detail && <span className="mt-0.5 block text-[10px] leading-4 text-slate-500">{props.detail}</span>}
      </span>
    </button>
  );
}

const inputClass = 'w-full rounded-xl border border-white/[0.09] bg-black/20 px-3 py-2.5 font-mono text-xs text-slate-200 outline-none placeholder:text-slate-600 focus:border-sky-200/30 disabled:opacity-50';
const buttonClass = 'flex items-center gap-1.5 rounded-xl border border-white/10 px-3 py-2 text-xs text-slate-300 transition hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40';
const primaryClass = 'flex items-center gap-1.5 rounded-xl bg-sky-300 px-3 py-2 text-xs font-semibold text-[#13202f] transition hover:bg-sky-200 disabled:cursor-not-allowed disabled:opacity-40';

export default function IntegrationsPanel(props: {
  section: IntegrationsSection;
  workspaceDir: string;
  onNotice: (message: string) => void;
  /** Called after settings were saved so the rest of the app can refresh. */
  onChanged?: () => void;
}) {
  const { workspaceDir, onNotice, onChanged } = props;
  const available = coreAvailable();
  const [view, setView] = useState<ProjectView | null>(null);
  const [draft, setDraft] = useState<ProjectSettings | null>(null);
  const [status, setStatus] = useState<CoreStatus | null>(null);
  const [report, setReport] = useState<RuntimeReport | null>(null);
  const [sandbox, setSandbox] = useState<SandboxStatus | null>(null);
  const [ping, setPing] = useState<PingResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'' | 'load' | 'save' | 'ping' | 'launch' | 'detect' | 'sandbox'>('');
  const [usageKey, setUsageKey] = useState(0);
  const [copyText, setCopyText] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!available || !workspaceDir) return;
    setBusy('load');
    setError('');
    try {
      const [nextView, nextStatus] = await Promise.all([coreApi.project(workspaceDir), coreApi.status()]);
      setView(nextView);
      setDraft(nextView.settings);
      setCopyText(null);
      setStatus(nextStatus);
    } catch (loadError) {
      setError(errorText(loadError));
    } finally {
      setBusy('');
    }
  }, [available, workspaceDir]);

  const detect = useCallback(async () => {
    if (!available) return;
    setBusy('detect');
    try {
      setReport(await coreApi.detectRuntimes());
    } catch (detectError) {
      setError(errorText(detectError));
    } finally {
      setBusy('');
    }
  }, [available]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (props.section === 'runtime' && !report) void detect(); }, [props.section, report, detect]);

  const dirty = useMemo(() => Boolean(view && draft && JSON.stringify({ ...view.settings, updatedAt: 0 }) !== JSON.stringify({ ...draft, updatedAt: 0 })), [view, draft]);

  const refreshSandbox = useCallback(async () => {
    if (!view || !(view.settings.runtime.kind === 'docker' || view.settings.runtime.kind === 'podman')) {
      setSandbox(null);
      return;
    }
    try {
      setSandbox(await coreApi.sandbox(workspaceDir, 'status'));
    } catch (sandboxError) {
      setSandbox({ engine: view.settings.runtime.kind, name: view.sandboxName, exists: false, running: false, error: errorText(sandboxError) });
    }
  }, [view, workspaceDir]);

  useEffect(() => { if (props.section === 'runtime') void refreshSandbox(); }, [props.section, refreshSandbox]);

  if (!available) {
    return (
      <div className="flex items-start gap-2 rounded-xl border border-white/[0.08] bg-black/20 p-4 text-xs leading-5 text-slate-400">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-200" />
        <span>Claude Code routing, Docker/Podman sandboxes and WSL are provided by Alisa's Rust core, which runs inside the desktop app. Open Alisa Studio with <code className="text-slate-300">bun run app</code> to use them.</span>
      </div>
    );
  }

  if (!draft || !view) {
    return <div className="flex items-center gap-2 py-10 text-xs text-slate-500">{error ? <><CircleAlert className="h-4 w-4 text-rose-300" />{error}</> : <><Loader2 className="h-4 w-4 alisa-spinner" />Loading project integrations…</>}</div>;
  }

  const updateClaude = (patch: Partial<ProjectSettings['claudeCode']>) => setDraft(previous => previous && { ...previous, claudeCode: { ...previous.claudeCode, ...patch } });
  const updateRuntime = (patch: Partial<ProjectSettings['runtime']>) => setDraft(previous => previous && { ...previous, runtime: { ...previous.runtime, ...patch } });
  const updateWorktree = (patch: Partial<WorktreeSetup>) => setDraft(previous => previous && { ...previous, worktree: { ...previous.worktree, ...patch } });

  const save = async (next = draft) => {
    setBusy('save');
    setError('');
    try {
      const saved = await coreApi.saveProject({ ...next, path: workspaceDir });
      setView(saved);
      setDraft(saved.settings);
      setCopyText(null);
      setStatus(await coreApi.status());
      onChanged?.();
      onNotice('Saved for this project');
      return true;
    } catch (saveError) {
      setError(errorText(saveError));
      return false;
    } finally {
      setBusy('');
    }
  };

  const runPing = async () => {
    if (dirty && !(await save())) return;
    setBusy('ping');
    setPing(null);
    try {
      setPing(await coreApi.ping(workspaceDir));
      setStatus(await coreApi.status());
      setUsageKey(key => key + 1);
    } catch (pingError) {
      setPing({ ok: false, latencyMs: 0, model: '', reply: '', error: errorText(pingError) });
    } finally {
      setBusy('');
    }
  };

  const launch = async () => {
    if (dirty && !(await save())) return;
    setBusy('launch');
    try {
      onNotice(await coreApi.launchClaudeCode(workspaceDir));
    } catch (launchError) {
      setError(errorText(launchError));
    } finally {
      setBusy('');
    }
  };

  const sandboxAction = async (action: 'start' | 'stop' | 'remove') => {
    if (dirty && !(await save())) return;
    if (action === 'remove' && !window.confirm('Delete this project\'s sandbox container? Your project files are a bind mount and stay untouched; anything installed inside the container is lost.')) return;
    setBusy('sandbox');
    setError('');
    try {
      setSandbox(await coreApi.sandbox(workspaceDir, action));
      onNotice(action === 'start' ? 'Sandbox is running' : action === 'stop' ? 'Sandbox stopped' : 'Sandbox removed');
    } catch (sandboxError) {
      setError(errorText(sandboxError));
    } finally {
      setBusy('');
    }
  };

  const claude = draft.claudeCode;
  const runtime = draft.runtime;
  const engineInfo = runtime.kind === 'docker' ? report?.docker : runtime.kind === 'podman' ? report?.podman : undefined;
  const setupGuide = runtimeSetup(runtime.kind, report ?? null);

  const footer = (
    <>
      {error && <div className="flex items-start gap-2 rounded-xl border border-rose-300/15 bg-rose-300/[0.06] px-3 py-2 text-xs text-rose-200"><CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span className="min-w-0 break-words">{error}</span></div>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void save()} disabled={!dirty || busy !== ''} className={primaryClass}>{busy === 'save' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Save className="h-3.5 w-3.5" />}Save for this project</button>
        {dirty && <span className="text-[10px] text-amber-200/80">Unsaved changes</span>}
        <button type="button" onClick={() => void load()} disabled={busy !== ''} className={'ml-auto ' + buttonClass} title="Reload"><RefreshCcw className={'h-3.5 w-3.5 ' + (busy === 'load' ? 'alisa-spinner' : '')} /></button>
      </div>
    </>
  );

  if (props.section === 'claude') {
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-sky-300/15 bg-sky-300/[0.05] p-3 text-[11px] leading-5 text-slate-300">
          <div className="mb-1 flex items-center gap-2 font-medium text-sky-100"><Route className="h-3.5 w-3.5" />Claude Code through your provider, for this project only</div>
          Claude Code that Alisa starts for <span className="font-mono text-sky-100">{workspaceDir.split(/[\\/]/).filter(Boolean).at(-1)}</span> (CLI agent runs, the integrated terminal and the button below) goes through {view.effectiveProvider || 'your provider'}. A <code>claude</code> you start anywhere else keeps using your normal Anthropic account: nothing is written to <code>~/.claude</code>, the project's <code>.claude/</code> folder or your shell profile.
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[10px]">
          <Pill tone={status?.bridgeRunning ? 'ok' : 'warn'}><Plug className="h-3 w-3" />{status?.bridgeRunning ? `Bridge on ${status.bridgeUrl?.replace('http://', '')}` : status?.bridgeError || 'Bridge not running'}</Pill>
          {status && <Pill tone="off">{status.stats.requests} requests · {status.stats.errors} errors</Pill>}
          {status?.stats.lastModel && <Pill tone="off">last → {status.stats.lastModel}</Pill>}
        </div>
        {status?.stats.lastError && <div className="truncate text-[10px] text-rose-200/70" title={status.stats.lastError}>Last error: {status.stats.lastError}</div>}

        <Toggle checked={claude.enabled} onChange={enabled => updateClaude({ enabled })} label="Route Claude Code for this project" detail="Off: Claude Code started from Alisa uses your normal Claude login." />

        <div className={'space-y-4 ' + (claude.enabled ? '' : 'pointer-events-none opacity-50')}>
          <div>
            <div className="mb-1.5 text-[10px] uppercase tracking-[0.15em] text-slate-600">Connection</div>
            <div className="grid gap-2 sm:grid-cols-2">
              {([
                ['translate', 'Translate (recommended)', 'Alisa converts Anthropic ⇄ OpenAI on a loopback bridge. Works with OmniRoute, OpenRouter, Ollama or any OpenAI-compatible provider. Your provider key never leaves Alisa.'],
                ['direct', 'Direct', 'Claude Code talks to the provider itself. Only for gateways that already serve the Anthropic /v1/messages API.'],
              ] as [BridgeMode, string, string][]).map(([mode, title, detail]) => (
                <button key={mode} type="button" onClick={() => updateClaude({ mode })} className={'rounded-xl border p-3 text-left transition ' + (claude.mode === mode ? 'border-sky-300/40 bg-sky-300/[0.08]' : 'border-white/[0.08] hover:bg-white/[0.04]')}>
                  <div className="text-xs font-medium text-slate-200">{title}</div>
                  <div className="mt-1 text-[10px] leading-4 text-slate-500">{detail}</div>
                </button>
              ))}
            </div>
          </div>

          <Field label="Provider" hint={view.providerError || undefined}>
            <select value={claude.providerId} onChange={event => updateClaude({ providerId: event.target.value })} className={inputClass}>
              <option value="" className="bg-[#171b25]">Follow Alisa's active provider{view.providers.find(provider => provider.active) ? ` (${view.providers.find(provider => provider.active)!.name})` : ''}</option>
              {view.providers.map(provider => <option key={provider.id} value={provider.id} className="bg-[#171b25]">{provider.name}{provider.hasKey ? '' : ' · no key'}</option>)}
            </select>
          </Field>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Main model route" hint="Used for normal Claude Code turns and sub-agents.">
              <input value={claude.model} onChange={event => updateClaude({ model: event.target.value })} placeholder={view.effectiveModel || 'auto/best-coding'} className={inputClass} />
            </Field>
            <Field label="Fast model route" hint="Claude Code's background calls (titles, summaries). Empty = main route.">
              <input value={claude.smallModel} onChange={event => updateClaude({ smallModel: event.target.value })} placeholder={view.effectiveSmallModel || 'same as main'} className={inputClass} />
            </Field>
          </div>

          <Toggle checked={claude.disableNonessentialTraffic} onChange={disableNonessentialTraffic => updateClaude({ disableNonessentialTraffic })} label="Block non-essential Anthropic traffic" detail="Telemetry, auto-update checks and error reports would bypass your gateway. Recommended." />

          {view.claudeCodeError && claude.enabled && <div className="flex items-start gap-2 rounded-xl border border-amber-300/15 bg-amber-300/[0.06] px-3 py-2 text-xs text-amber-100"><CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />{view.claudeCodeError}</div>}

          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void runPing()} disabled={busy !== '' || !claude.enabled} className={buttonClass}>{busy === 'ping' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Wifi className="h-3.5 w-3.5" />}Test through the bridge</button>
            <button type="button" onClick={() => void launch()} disabled={busy !== ''} className={buttonClass}>{busy === 'launch' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <ExternalLink className="h-3.5 w-3.5" />}Open Claude Code here</button>
          </div>
          {ping && (
            <div className={'flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ' + (ping.ok ? 'border-emerald-300/15 bg-emerald-300/[0.06] text-emerald-100' : 'border-rose-300/15 bg-rose-300/[0.06] text-rose-200')}>
              {ping.ok ? <CircleCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
              <span className="min-w-0 break-words">{ping.ok ? `${ping.model} answered “${ping.reply.trim() || '(empty)'}” in ${ping.latencyMs} ms` : ping.error}</span>
            </div>
          )}

          {Object.keys(view.envPreview).length > 0 && (
            <details className="rounded-xl border border-white/[0.07] bg-black/20">
              <summary className="cursor-pointer px-3 py-2 text-[10px] text-slate-500 hover:text-slate-300">Environment Claude Code receives (this project only)</summary>
              <div className="space-y-0.5 border-t border-white/[0.06] p-3 font-mono text-[10px]">
                {Object.entries(view.envPreview).map(([name, value]) => <div key={name} className="flex gap-2"><span className="shrink-0 text-slate-500">{name}</span><span className="min-w-0 truncate text-slate-300">{value}</span></div>)}
                <div className="pt-1 text-slate-600">ANTHROPIC_API_KEY is removed from these processes so a real Anthropic key is never sent to the gateway.</div>
              </div>
            </details>
          )}
        </div>
        <UsagePanel workspaceDir={workspaceDir} refreshKey={usageKey} />
        {footer}
      </div>
    );
  }

  if (props.section === 'worktrees') {
    const worktree = draft.worktree;
    const lines = copyText ?? worktree.copyFiles.join('\n');
    const problems = lines.split('\n').map(line => [line.trim(), copyPatternProblem(line)] as const).filter(([, problem]) => problem);
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-sky-300/15 bg-sky-300/[0.05] p-3 text-[11px] leading-5 text-slate-300">
          <div className="mb-1 flex items-center gap-2 font-medium text-sky-100"><FolderGit2 className="h-3.5 w-3.5" />Ready-to-work worktrees</div>
          A new agent worktree is a fresh checkout: files git ignores (<code>.env</code>, local config) and installed packages are missing. Alisa copies the files below into every new worktree of <span className="font-mono text-sky-100">{workspaceDir.split(/[\\/]/).filter(Boolean).at(-1)}</span>, then runs the setup command in a terminal tab you can watch. Nothing here is written into the repository.
        </div>
        <Field label="Files to copy into new worktrees" hint="One per line, relative to the project. * and ? work in the file name: .env*, config/*.local.json. Files already in the worktree are never overwritten; links are skipped.">
          <textarea
            value={lines}
            onChange={event => {
              setCopyText(event.target.value);
              updateWorktree({ copyFiles: event.target.value.split('\n').map(line => line.trim()).filter(Boolean) });
            }}
            rows={4}
            placeholder={'.env\n.env.local\nconfig/*.local.json'}
            className={inputClass + ' resize-y'}
            aria-label="Files to copy into new worktrees"
          />
        </Field>
        {problems.length > 0 && <div className="space-y-0.5 text-[10px] text-amber-200">{problems.map(([line, problem]) => <div key={line}><span className="font-mono">{line}</span>: {problem}</div>)}</div>}
        <Field label="Setup command" hint="Runs in a Setup terminal tab when you create a worktree in the workspace view, and from New → Setup script. One line; chain steps with ; or &&.">
          <input value={worktree.setupCommand} onChange={event => updateWorktree({ setupCommand: event.target.value })} placeholder="bun install" className={inputClass} aria-label="Setup command" />
        </Field>
        <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
          <Field label="Run command" hint="New → Run script starts it with its own PORT, so several worktrees can run their dev servers at once.">
            <input value={worktree.runCommand} onChange={event => updateWorktree({ runCommand: event.target.value })} placeholder="bun run dev" className={inputClass} aria-label="Run command" />
          </Field>
          <Field label="First port">
            <input type="number" min={1024} max={65000} value={worktree.runPort} onChange={event => updateWorktree({ runPort: Number(event.target.value) || 3000 })} className={inputClass} aria-label="First port" />
          </Field>
        </div>
        {footer}
      </div>
    );
  }

  const kinds: { id: RuntimeKind; label: string; detail: string; icon: ReactNode; ready: boolean | undefined; note?: string | null }[] = [
    { id: 'local', label: 'This computer', detail: 'Run on the host as before.', icon: <Cpu className="h-4 w-4" />, ready: true },
    { id: 'docker', label: 'Docker sandbox', detail: 'One container per project, folder mounted at /workspace.', icon: <Container className="h-4 w-4" />, ready: report ? report.docker.daemonRunning : undefined, note: report?.docker.error },
    { id: 'podman', label: 'Podman sandbox', detail: 'Rootless containers, same layout as Docker.', icon: <Box className="h-4 w-4" />, ready: report ? report.podman.daemonRunning : undefined, note: report?.podman.error },
    { id: 'wsl', label: 'WSL 2 (Linux VM)', detail: 'A Linux distribution on Windows, opened in this folder.', icon: <Server className="h-4 w-4" />, ready: report ? report.wsl.installed && report.wsl.distros.length > 0 : undefined, note: report?.wsl.supported === false ? 'Windows only' : report?.wsl.error },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[11px] leading-5 text-slate-400">Where the integrated terminal's <span className="text-slate-200">sandbox</span> shell and, if you allow it, the agent's commands run for this project. Remote VMs keep using the terminal's SSH tab.</div>
        <button type="button" onClick={() => void detect()} disabled={busy !== ''} className={buttonClass} title="Detect Docker, Podman and WSL again"><RefreshCcw className={'h-3.5 w-3.5 ' + (busy === 'detect' ? 'alisa-spinner' : '')} />Detect</button>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        {kinds.map(kind => (
          <button key={kind.id} type="button" onClick={() => updateRuntime({ kind: kind.id, wslDistro: kind.id === 'wsl' && !runtime.wslDistro ? (report?.wsl.distros.find(distro => distro.isDefault)?.name || report?.wsl.distros[0]?.name || '') : runtime.wslDistro })} className={'rounded-xl border p-3 text-left transition ' + (runtime.kind === kind.id ? 'border-sky-300/40 bg-sky-300/[0.08]' : 'border-white/[0.08] hover:bg-white/[0.04]')}>
            <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
              <span className="text-sky-200">{kind.icon}</span>{kind.label}
              <span className="ml-auto">{kind.ready === undefined ? <Loader2 className="h-3 w-3 alisa-spinner text-slate-600" /> : kind.ready ? <CircleCheck className="h-3.5 w-3.5 text-emerald-300" /> : <CircleAlert className="h-3.5 w-3.5 text-slate-600" />}</span>
            </div>
            <div className="mt-1 text-[10px] leading-4 text-slate-500">{kind.detail}</div>
            {kind.ready === false && kind.note && <div className="mt-1 line-clamp-2 text-[10px] leading-4 text-amber-200/70">{kind.note}</div>}
          </button>
        ))}
      </div>

      {setupGuide && <SetupGuide guide={setupGuide} />}

      {(runtime.kind === 'docker' || runtime.kind === 'podman') && (
        <div className="space-y-3 rounded-xl border border-white/[0.07] bg-black/15 p-3">
          {engineInfo && <div className="text-[10px] text-slate-500">{engineInfo.clientVersion || engineInfo.name}{engineInfo.serverVersion ? ` · engine ${engineInfo.serverVersion}` : ''}</div>}
          <Field label="Image" hint={view.devcontainerImage && view.devcontainerImage !== runtime.image ? undefined : 'Any image with sh. The default has Node, Python, git and build tools.'}>
            <input value={runtime.image} onChange={event => updateRuntime({ image: event.target.value })} placeholder="node:22-bookworm" className={inputClass} />
          </Field>
          {view.devcontainerImage && view.devcontainerImage !== runtime.image && (
            <button type="button" onClick={() => updateRuntime({ image: view.devcontainerImage || runtime.image })} className="text-[10px] text-sky-300 hover:text-sky-200">Use this project's devcontainer image: {view.devcontainerImage}</button>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Memory limit"><input value={runtime.memory} onChange={event => updateRuntime({ memory: event.target.value })} placeholder="unlimited (e.g. 4g)" className={inputClass} /></Field>
            <Field label="CPU limit"><input value={runtime.cpus} onChange={event => updateRuntime({ cpus: event.target.value })} placeholder="unlimited (e.g. 2)" className={inputClass} /></Field>
          </div>
          <Toggle checked={runtime.network} onChange={network => updateRuntime({ network })} label="Network access" detail="Needed for package installs. Off creates the container with --network none (applies when it is next created)." />
          <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3">
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-slate-500" title={view.sandboxName}>{view.sandboxName}</span>
            {sandbox && <Pill tone={sandbox.running ? 'ok' : sandbox.exists ? 'warn' : 'off'}>{sandbox.error ? 'unavailable' : sandbox.running ? 'running' : sandbox.exists ? 'stopped' : 'not created'}</Pill>}
            <button type="button" onClick={() => void sandboxAction('start')} disabled={busy !== '' || sandbox?.running || !engineInfo?.daemonRunning} title={engineInfo?.daemonRunning ? undefined : `${engineInfo?.name ?? 'The engine'} is not ready yet`} className={buttonClass}>{busy === 'sandbox' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Play className="h-3.5 w-3.5" />}{sandbox?.exists ? 'Start' : 'Create & start'}</button>
            <button type="button" onClick={() => void sandboxAction('stop')} disabled={busy !== '' || !sandbox?.running} className={buttonClass}><Square className="h-3 w-3" />Stop</button>
            <button type="button" onClick={() => void sandboxAction('remove')} disabled={busy !== '' || !sandbox?.exists} className={buttonClass} title="Delete the container (project files stay)"><Trash2 className="h-3.5 w-3.5" /></button>
          </div>
          {sandbox?.error && <div className="text-[10px] leading-4 text-amber-200/70">{sandbox.error}</div>}
        </div>
      )}

      {runtime.kind === 'wsl' && (
        <div className="space-y-3 rounded-xl border border-white/[0.07] bg-black/15 p-3">
          <Field label="Distribution" hint="Install one with: wsl --install -d Ubuntu">
            <select value={runtime.wslDistro} onChange={event => updateRuntime({ wslDistro: event.target.value })} className={inputClass}>
              <option value="" className="bg-[#171b25]">Choose…</option>
              {(report?.wsl.distros || []).map(distro => <option key={distro.name} value={distro.name} className="bg-[#171b25]">{distro.name} · WSL {distro.version}{distro.isDefault ? ' · default' : ''}</option>)}
            </select>
          </Field>
        </div>
      )}

      {runtime.kind !== 'local' && (
        <Toggle checked={runtime.agentCommands} onChange={agentCommands => updateRuntime({ agentCommands })} label="Run the agent's terminal commands here too" detail="The Alisa agent's terminal tool runs inside this runtime. Folders outside the project (agent worktrees) still run on the host." />
      )}
      {footer}
    </div>
  );
}
