import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Bot,
  BookOpen,
  CircleAlert,
  CircleCheck,
  Download,
  FileText,
  FolderOpen,
  Loader2,
  Package,
  Puzzle,
  RefreshCcw,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import {
  coreApi,
  coreAvailable,
  pluginRunsCode,
  type InstalledPlugin,
  type PluginSuggestion,
  type PluginView,
  type PluginsView,
} from '../core-api';
import { desktopAPI } from '../desktop';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const buttonClass = 'flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-[11px] text-slate-300 transition hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40';
const primaryClass = 'flex items-center gap-1.5 rounded-lg bg-sky-300 px-2.5 py-1.5 text-[11px] font-semibold text-[#13202f] transition hover:bg-sky-200 disabled:cursor-not-allowed disabled:opacity-40';
const warnClass = 'flex items-center gap-1.5 rounded-lg bg-amber-300 px-2.5 py-1.5 text-[11px] font-semibold text-[#2a1f08] transition hover:bg-amber-200 disabled:cursor-not-allowed disabled:opacity-40';

function Badge(props: { tone: 'ok' | 'warn' | 'bad' | 'off' | 'info'; children: ReactNode; title?: string }) {
  const tone = {
    ok: 'border-emerald-300/25 bg-emerald-300/10 text-emerald-200',
    warn: 'border-amber-300/30 bg-amber-300/10 text-amber-200',
    bad: 'border-rose-300/30 bg-rose-300/10 text-rose-200',
    info: 'border-sky-300/25 bg-sky-300/10 text-sky-200',
    off: 'border-white/10 bg-white/[0.04] text-slate-500',
  }[props.tone];
  return <span title={props.title} className={'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] ' + tone}>{props.children}</span>;
}

function countLine(plugin: InstalledPlugin) {
  const { contents } = plugin;
  const parts: string[] = [];
  const add = (count: number, one: string, many = one + 's') => { if (count) parts.push(`${count} ${count === 1 ? one : many}`); };
  add(contents.skills.length, 'skill');
  add(contents.commands.length, 'command');
  add(contents.agents.length, 'agent');
  add(contents.outputStyles.length, 'output style');
  add(contents.hooks.length, 'hook');
  add(contents.mcpServers.length, 'MCP server');
  add(contents.lspServers.length, 'language server');
  add(contents.otherCode.length, 'program');
  return parts.join(' · ') || 'nothing recognised';
}

/** Files worth opening before approving code. */
function reviewFiles(plugin: InstalledPlugin) {
  const files = ['.claude-plugin/plugin.json'];
  if (plugin.contents.hooks.length) files.push('hooks/hooks.json');
  if (plugin.contents.mcpServers.length) files.push('.mcp.json');
  if (plugin.contents.lspServers.length) files.push('.lsp.json');
  return files;
}

function List(props: { label: string; items: string[]; tone?: 'warn' }) {
  if (!props.items.length) return null;
  return (
    <div>
      <div className={'mb-1 text-[10px] uppercase tracking-[0.14em] ' + (props.tone === 'warn' ? 'text-amber-200/80' : 'text-slate-600')}>{props.label}</div>
      <ul className="space-y-0.5">
        {props.items.slice(0, 40).map(item => <li key={item} className={'break-all font-mono text-[10px] leading-4 ' + (props.tone === 'warn' ? 'text-amber-100' : 'text-slate-400')}>{item}</li>)}
        {props.items.length > 40 && <li className="text-[10px] text-slate-600">… and {props.items.length - 40} more</li>}
      </ul>
    </div>
  );
}

function FileViewer(props: { plugin: InstalledPlugin; files: string[] }) {
  const [open, setOpen] = useState('');
  const [text, setText] = useState('');
  const show = async (file: string) => {
    if (open === file) { setOpen(''); return; }
    setOpen(file);
    try { setText(await coreApi.pluginReadFile(props.plugin.name, file)); } catch (error) { setText(errorText(error)); }
  };
  return (
    <div>
      <div className="flex flex-wrap gap-1.5">
        {props.files.map(file => (
          <button key={file} type="button" onClick={() => void show(file)} className={'flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-[10px] ' + (open === file ? 'border-sky-300/30 bg-sky-300/10 text-sky-100' : 'border-white/10 text-slate-400 hover:bg-white/[0.05]')}>
            <FileText className="h-3 w-3" />{file}
          </button>
        ))}
      </div>
      {open && <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/[0.07] bg-black/40 p-2.5 font-mono text-[10px] leading-4 text-slate-300">{text}</pre>}
    </div>
  );
}

function Details(props: { plugin: PluginView }) {
  const { plugin } = props;
  const files = [...reviewFiles(plugin), ...plugin.contents.skills.slice(0, 6).map(skill => `${skill}/SKILL.md`), ...plugin.contents.commands.slice(0, 4), ...plugin.contents.agents.slice(0, 4)];
  return (
    <div className="mt-3 space-y-3 border-t border-white/[0.06] pt-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <List label="Skills" items={plugin.contents.skills} />
        <List label="Commands" items={plugin.contents.commands} />
        <List label="Agents" items={plugin.contents.agents} />
        <List label="Output styles" items={plugin.contents.outputStyles} />
        <List label="Hooks (run code)" items={plugin.contents.hooks} tone="warn" />
        <List label="MCP servers (run code)" items={plugin.contents.mcpServers} tone="warn" />
        <List label="Language servers (run code)" items={plugin.contents.lspServers} tone="warn" />
        <List label="Programs (run code)" items={plugin.contents.otherCode} tone="warn" />
        <List label="Scripts a skill may ask to run" items={plugin.contents.scripts} />
        <List label="Warnings" items={plugin.warnings} tone="warn" />
      </div>
      <div className="font-mono text-[10px] leading-4 text-slate-600">
        <div className="break-all">from {plugin.source}</div>
        {plugin.commit && <div>commit {plugin.commit.slice(0, 12)} · sha256 {plugin.digest.slice(0, 12)}</div>}
        <div className="break-all">in {plugin.dir}</div>
        <div>{plugin.contents.files} files · {(plugin.contents.bytes / 1024).toFixed(0)} KB</div>
      </div>
      <FileViewer plugin={plugin} files={[...new Set(files)]} />
    </div>
  );
}

/** Confirmation before a plugin may run programs. */
function ApproveDialog(props: { plugin: InstalledPlugin; again: boolean; busy: boolean; onCancel: () => void; onApprove: () => void }) {
  const { plugin } = props;
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={`Allow ${plugin.name} to run code`}>
      <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-amber-300/20 bg-[#1a1d25] shadow-2xl">
        <div className="flex items-start gap-3 border-b border-white/[0.08] px-5 py-4">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-slate-100">{props.again ? `${plugin.name} changed — approve it again?` : `Allow ${plugin.name} to run programs?`}</h3>
            <p className="mt-1 text-[11px] leading-5 text-slate-400">
              Claude Code runs these on this computer, with your user account, whenever Alisa starts it for this project. They run outside Alisa's approval prompts and outside the project's sandbox. Approval covers this exact version; an update asks again.
            </p>
          </div>
          <button type="button" aria-label="Cancel" onClick={props.onCancel} className="rounded-lg p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200"><X className="h-4 w-4" /></button>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
          <List label="Hooks" items={plugin.contents.hooks} tone="warn" />
          <List label="MCP servers" items={plugin.contents.mcpServers} tone="warn" />
          <List label="Language servers" items={plugin.contents.lspServers} tone="warn" />
          <List label="Programs" items={plugin.contents.otherCode} tone="warn" />
          <div className="font-mono text-[10px] text-slate-600">from {plugin.source}{plugin.commit ? ` · commit ${plugin.commit.slice(0, 12)}` : ''}</div>
          <FileViewer plugin={plugin} files={reviewFiles(plugin)} />
        </div>
        <div className="flex justify-end gap-2 border-t border-white/[0.08] px-5 py-3">
          <button type="button" onClick={props.onCancel} className={buttonClass}>Cancel</button>
          <button type="button" onClick={props.onApprove} disabled={props.busy} className={warnClass}>{props.busy ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <ShieldAlert className="h-3.5 w-3.5" />}Allow and enable</button>
        </div>
      </div>
    </div>
  );
}

export default function PluginsPanel(props: { workspaceDir: string; onNotice: (message: string) => void; onChanged?: () => void }) {
  const { workspaceDir, onNotice, onChanged } = props;
  const available = coreAvailable();
  const [view, setView] = useState<PluginsView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [source, setSource] = useState('');
  const [expanded, setExpanded] = useState('');
  const [confirmRemove, setConfirmRemove] = useState('');
  const [approve, setApprove] = useState<{ plugin: InstalledPlugin; again: boolean } | null>(null);
  const [progress, setProgress] = useState('');

  const load = useCallback(async () => {
    if (!available || !workspaceDir) return;
    try {
      setView(await coreApi.plugins(workspaceDir));
      setError('');
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [available, workspaceDir]);

  useEffect(() => { setBusy('load'); void load().finally(() => setBusy('')); }, [load]);

  // The core installs the built-in plugins in the background on start.
  const bundledInstalling = Boolean(view?.bundled?.some(item => item.installing));
  useEffect(() => {
    if (!bundledInstalling) return;
    const timer = window.setInterval(() => void load(), 2500);
    return () => window.clearInterval(timer);
  }, [bundledInstalling, load]);

  const retryBundled = async () => {
    setBusy('bundled');
    setError('');
    try {
      changed(await coreApi.pluginInstallBundled(workspaceDir));
    } catch (retryError) {
      setError(errorText(retryError));
    } finally {
      setBusy('');
    }
  };

  const changed = (next: PluginsView) => { setView(next); onChanged?.(); };

  const enable = async (plugin: InstalledPlugin, enabled: boolean, allowCode = false) => {
    if (enabled && pluginRunsCode(plugin.contents) && !allowCode) {
      setApprove({ plugin, again: false });
      return;
    }
    setBusy('enable:' + plugin.name);
    try {
      changed(await coreApi.pluginEnable(workspaceDir, plugin.name, enabled, allowCode));
      onNotice(enabled ? `${plugin.name} is on for this project · new agent tabs and runs load it` : `${plugin.name} is off for this project`);
      setApprove(null);
    } catch (enableError) {
      setError(errorText(enableError));
    } finally {
      setBusy('');
    }
  };

  /** Install, then enable at once when it only holds instructions; otherwise ask. */
  const install = async (spec: string, thenEnable: boolean) => {
    setBusy('install:' + spec);
    setError('');
    try {
      const plugin = await coreApi.pluginInstall(spec);
      onNotice(`Installed ${plugin.name}${plugin.version ? ' ' + plugin.version : ''}`);
      if (thenEnable && !pluginRunsCode(plugin.contents)) {
        changed(await coreApi.pluginEnable(workspaceDir, plugin.name, true, false));
      } else {
        await load();
        onChanged?.();
        if (thenEnable) setApprove({ plugin, again: false });
      }
      return plugin;
    } catch (installError) {
      setError(errorText(installError));
      return null;
    } finally {
      setBusy('');
    }
  };

  const update = async (plugin: PluginView) => {
    setBusy('update:' + plugin.name);
    try {
      const next = await coreApi.pluginUpdate(plugin.name);
      await load();
      onChanged?.();
      onNotice(next.digest === plugin.digest ? `${plugin.name} is already up to date` : `Updated ${plugin.name}`);
    } catch (updateError) {
      setError(errorText(updateError));
    } finally {
      setBusy('');
    }
  };

  const remove = async (plugin: PluginView) => {
    setBusy('remove:' + plugin.name);
    try {
      await coreApi.pluginRemove(plugin.name);
      setConfirmRemove('');
      await load();
      onChanged?.();
      onNotice(`Removed ${plugin.name}`);
    } catch (removeError) {
      setError(errorText(removeError));
    } finally {
      setBusy('');
    }
  };

  const suggestions = view?.suggestions ?? [];
  const pendingAuto = useMemo(() => suggestions.filter(item => !item.runsCode && !item.enabled), [suggestions]);

  /** The one-click set-up: every suggested plugin that only holds instructions. */
  const setUpSuggested = async () => {
    setBusy('auto');
    setError('');
    const failed: string[] = [];
    let done = 0;
    for (const item of pendingAuto) {
      setProgress(`${item.title} (${done + 1}/${pendingAuto.length})`);
      try {
        const name = item.installedName || (await coreApi.pluginInstall(item.source)).name;
        await coreApi.pluginEnable(workspaceDir, name, true, false);
        done += 1;
      } catch (autoError) {
        failed.push(`${item.title}: ${errorText(autoError)}`);
      }
    }
    setProgress('');
    await load();
    onChanged?.();
    setBusy('');
    if (failed.length) setError(failed.join('\n'));
    onNotice(`Set up ${done} suggested plugin${done === 1 ? '' : 's'} for this project${failed.length ? ` · ${failed.length} failed` : ''}`);
  };

  const browse = async () => {
    const folder = await desktopAPI.openFolderPicker?.();
    if (folder) setSource(folder);
  };

  if (!available) return <div className="rounded-xl border border-white/[0.08] p-4 text-xs text-slate-400">Skills and plugins are managed by the Alisa desktop app (Rust core).</div>;
  if (!view) {
    return <div className="flex items-center gap-2 p-4 text-xs text-slate-500">{busy ? <><Loader2 className="h-3.5 w-3.5 alisa-spinner" />Looking at the project…</> : error || 'Open a project first.'}</div>;
  }

  const installedNames = new Set(view.plugins.map(plugin => plugin.name));
  const bundled = view.bundled ?? [];
  const ownPlugins = view.plugins.filter(plugin => !plugin.bundled);
  const bundledMissing = bundled.some(item => !item.ready && !item.installing);
  const suggestionButton = (item: PluginSuggestion) => {
    const name = item.installedName || item.name;
    const installed = item.installed && installedNames.has(name);
    const plugin = view.plugins.find(entry => entry.name === name);
    if (installed && item.enabled) return <Badge tone="ok"><CircleCheck className="h-3 w-3" />On for this project</Badge>;
    if (installed && plugin) {
      return <button type="button" disabled={Boolean(busy)} onClick={() => void enable(plugin, true)} className={item.runsCode ? warnClass : primaryClass}>{item.runsCode ? <><ShieldAlert className="h-3.5 w-3.5" />Review & enable</> : <><CircleCheck className="h-3.5 w-3.5" />Enable</>}</button>;
    }
    const working = busy === 'install:' + item.source;
    return (
      <button type="button" disabled={Boolean(busy) || !view.gitAvailable} onClick={() => void install(item.source, true)} className={item.runsCode ? warnClass : primaryClass}>
        {working ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Download className="h-3.5 w-3.5" />}
        {item.runsCode ? 'Install & review' : 'Install & enable'}
      </button>
    );
  };

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-sky-300/15 bg-sky-300/[0.05] p-3 text-[11px] leading-5 text-slate-300">
        <div className="mb-1 flex items-center gap-2 font-medium text-sky-100"><Puzzle className="h-3.5 w-3.5" />Skills and plugins you add: per project</div>
        Apart from the three that come with Alisa, plugins install into Alisa's own folder and are switched on per project. Claude Code that Alisa starts for <span className="font-mono text-sky-100">{workspaceDir.split(/[\\/]/).filter(Boolean).at(-1)}</span> loads them with <code>--plugin-dir</code>, and Alisa's own agent can use their skills. Nothing is written to <code>~/.claude</code> or the project's <code>.claude/</code> folder, so a <code>claude</code> you start yourself is unchanged. Changes apply to agent tabs and runs started from now on.
      </div>

      {error && <div className="flex items-start gap-2 whitespace-pre-wrap rounded-xl border border-rose-300/20 bg-rose-300/[0.06] px-3 py-2 text-[11px] leading-5 text-rose-200"><CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span className="min-w-0 flex-1 break-words">{error}</span><button type="button" aria-label="Dismiss" onClick={() => setError('')} className="text-rose-200/60 hover:text-rose-100"><X className="h-3.5 w-3.5" /></button></div>}
      {!view.gitAvailable && <div className="rounded-xl border border-amber-300/20 bg-amber-300/[0.06] px-3 py-2 text-[11px] text-amber-200">git is not on PATH. Install Git to add plugins from GitHub; folders on this computer still work.</div>}

      {bundled.length > 0 && (
        <section>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Sparkles className="h-3.5 w-3.5 text-violet-200" />
            <h3 className="text-xs font-medium text-slate-200">Comes with Alisa · always on</h3>
            <span className="text-[10px] text-slate-600">every project, every agent Alisa starts</span>
            <div className="flex-1" />
            {bundledMissing && (
              <button type="button" onClick={() => void retryBundled()} disabled={Boolean(busy) || !view.gitAvailable} className={primaryClass}>
                {busy === 'bundled' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Download className="h-3.5 w-3.5" />}Install now
              </button>
            )}
          </div>
          <div className="grid gap-2">
            {bundled.map(item => {
              const plugin = view.plugins.find(entry => entry.name === item.name);
              const commit = item.source.split('@')[1] ?? '';
              return (
                <div key={item.name} className={'rounded-xl border px-3 py-2.5 ' + (item.ready ? 'border-violet-300/15 bg-violet-300/[0.04]' : item.error ? 'border-rose-300/20 bg-rose-300/[0.03]' : 'border-white/[0.07] bg-black/15')}>
                  <div className="flex items-start gap-3">
                    <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-200/80" />
                    <button type="button" onClick={() => plugin && setExpanded(expanded === item.name ? '' : item.name)} className="min-w-0 flex-1 text-left">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-slate-100">{item.title}</span>
                        <span className="font-mono text-[10px] text-slate-600">{item.name}{plugin?.version ? ` ${plugin.version}` : ''}</span>
                        {item.ready
                          ? <Badge tone="ok"><CircleCheck className="h-3 w-3" />on</Badge>
                          : item.installing
                            ? <Badge tone="info"><Loader2 className="h-3 w-3 alisa-spinner" />installing</Badge>
                            : <Badge tone={item.error ? 'bad' : 'off'}>{item.installed ? 'changed on disk' : 'not installed'}</Badge>}
                        <Badge tone="warn" title="Claude Code runs its hooks when Alisa starts it">runs hooks</Badge>
                        <Badge tone="off">{item.license}</Badge>
                      </div>
                      <div className="mt-0.5 text-[11px] leading-4 text-slate-400">{item.description}</div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-600">{item.homepage.replace(/^https:\/\//, '')} · commit {commit.slice(0, 12)}</div>
                    </button>
                  </div>
                  {item.error && <div className="mt-2 break-words text-[10px] leading-4 text-rose-200/90">{item.error}</div>}
                  {expanded === item.name && plugin && <Details plugin={plugin} />}
                </div>
              );
            })}
          </div>
          <div className="mt-1.5 text-[10px] leading-4 text-slate-600">
            Pinned to the commits Alisa was checked against; they cannot be turned off or removed here. In Claude Code their session hooks run as their authors designed (they need Node; Caveman also Git Bash) and keep small state files in <code>~/.claude</code>, <code>~/.config/ponytail</code> and <code>%APPDATA%\caveman</code>. If Claude offers to set up a status line, saying no keeps a <code>claude</code> you start yourself unchanged. Alisa's own agent follows their rules in every task.
          </div>
        </section>
      )}

      <section>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 text-sky-200" />
          <h3 className="text-xs font-medium text-slate-200">Suggested for this project</h3>
          <div className="flex-1" />
          {pendingAuto.length > 0 && (
            <button type="button" onClick={() => void setUpSuggested()} disabled={Boolean(busy) || !view.gitAvailable} className={primaryClass} title="Installs and enables every suggestion below that only holds instructions. Plugins that run code are left for you to review.">
              {busy === 'auto' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Wand2 className="h-3.5 w-3.5" />}
              {busy === 'auto' ? progress || 'Setting up…' : `Set up ${pendingAuto.length} suggested`}
            </button>
          )}
          <button type="button" onClick={() => { setBusy('load'); void load().finally(() => setBusy('')); }} disabled={Boolean(busy)} className={buttonClass} aria-label="Look at the project again"><RefreshCcw className={'h-3.5 w-3.5 ' + (busy === 'load' ? 'alisa-spinner' : '')} /></button>
        </div>
        <div className="mb-2 flex flex-wrap gap-1">
          {Object.entries(view.stack).map(([tag, why]) => <Badge key={tag} tone="off" title={why}>{tag}</Badge>)}
          {!Object.keys(view.stack).length && <span className="text-[10px] text-slate-600">Nothing recognised in this folder yet.</span>}
        </div>
        <div className="grid gap-2">
          {suggestions.map(item => (
            <div key={item.name} className="flex items-start gap-3 rounded-xl border border-white/[0.07] bg-black/15 px-3 py-2.5">
              {item.runsCode ? <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300/80" /> : <BookOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300/80" />}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-slate-100">{item.title}</span>
                  {item.runsCode ? <Badge tone="warn">runs code</Badge> : <Badge tone="ok">instructions only</Badge>}
                </div>
                <div className="mt-0.5 text-[11px] leading-4 text-slate-400">{item.description}</div>
                <div className="mt-1 text-[10px] leading-4 text-slate-600">Because: {item.reasons.join(', ')}{item.note ? ` · ${item.note}` : ''}</div>
              </div>
              <div className="shrink-0">{suggestionButton(item)}</div>
            </div>
          ))}
        </div>
        <div className="mt-1.5 text-[10px] leading-4 text-slate-600">From Anthropic's claude-plugins-official and skills repositories, pinned to reviewed commits.</div>
      </section>

      <section>
        <div className="mb-2 flex items-center gap-2"><Package className="h-3.5 w-3.5 text-sky-200" /><h3 className="text-xs font-medium text-slate-200">Installed</h3><span className="text-[10px] text-slate-600">{ownPlugins.length} in {view.storeDir}</span></div>
        {!ownPlugins.length && <div className="rounded-xl border border-dashed border-white/[0.08] px-3 py-3 text-[11px] text-slate-500">Nothing else installed yet.</div>}
        <div className="grid gap-2">
          {ownPlugins.map(plugin => {
            const code = pluginRunsCode(plugin.contents);
            const working = busy.endsWith(':' + plugin.name);
            return (
              <div key={plugin.name} className={'rounded-xl border px-3 py-2.5 ' + (plugin.changedOnDisk ? 'border-rose-300/20 bg-rose-300/[0.03]' : plugin.needsApproval ? 'border-amber-300/20 bg-amber-300/[0.03]' : 'border-white/[0.07] bg-black/15')}>
                <div className="flex items-start gap-3">
                  {plugin.contents.agents.length ? <Bot className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" /> : <Puzzle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />}
                  <button type="button" onClick={() => setExpanded(expanded === plugin.name ? '' : plugin.name)} className="min-w-0 flex-1 text-left">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs text-slate-100">{plugin.name}</span>
                      {plugin.version && <span className="text-[10px] text-slate-600">{plugin.version}</span>}
                      {code ? <Badge tone="warn">runs code</Badge> : <Badge tone="ok">instructions only</Badge>}
                      {plugin.format !== 'claude' && <Badge tone="info">{plugin.format === 'codex' ? 'Codex plugin' : 'skills'}</Badge>}
                      {plugin.enabled && !plugin.needsApproval && !plugin.changedOnDisk && <Badge tone="ok"><CircleCheck className="h-3 w-3" />on</Badge>}
                    </div>
                    {plugin.description && <div className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-slate-400">{plugin.description}</div>}
                    <div className="mt-0.5 text-[10px] text-slate-600">{countLine(plugin)}</div>
                  </button>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    {plugin.needsApproval && !plugin.changedOnDisk && <button type="button" disabled={Boolean(busy)} onClick={() => setApprove({ plugin, again: true })} className={warnClass}><ShieldAlert className="h-3.5 w-3.5" />Review again</button>}
                    {plugin.enabled
                      ? <button type="button" disabled={Boolean(busy)} onClick={() => void enable(plugin, false)} className={buttonClass}>{busy === 'enable:' + plugin.name ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : null}Turn off</button>
                      : <button type="button" disabled={Boolean(busy) || plugin.changedOnDisk} onClick={() => void enable(plugin, true)} className={code ? warnClass : primaryClass}>{busy === 'enable:' + plugin.name ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : code ? <ShieldAlert className="h-3.5 w-3.5" /> : null}{code ? 'Review & enable' : 'Enable'}</button>}
                    <button type="button" disabled={Boolean(busy)} onClick={() => void update(plugin)} className={buttonClass} title={plugin.changedOnDisk ? 'Reinstall from the source' : 'Install again from the same source'}>{busy === 'update:' + plugin.name ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <RefreshCcw className="h-3.5 w-3.5" />}{plugin.changedOnDisk ? 'Reinstall' : 'Update'}</button>
                    {confirmRemove === plugin.name
                      ? <button type="button" disabled={working} onClick={() => void remove(plugin)} className="flex items-center gap-1.5 rounded-lg bg-rose-300 px-2.5 py-1.5 text-[11px] font-semibold text-[#2a0f14] hover:bg-rose-200">{busy === 'remove:' + plugin.name ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Trash2 className="h-3.5 w-3.5" />}Remove from all projects</button>
                      : <button type="button" disabled={Boolean(busy)} onClick={() => setConfirmRemove(plugin.name)} className={buttonClass} aria-label={`Remove ${plugin.name}`}><Trash2 className="h-3.5 w-3.5" /></button>}
                  </div>
                </div>
                {plugin.changedOnDisk && <div className="mt-2 text-[10px] leading-4 text-rose-200/90">{code ? 'Its files changed after you approved it' : 'It now has hooks, servers or programs it did not have when installed'}, so it is not loaded. Reinstall it to review it again, or remove it.</div>}
                {plugin.needsApproval && !plugin.changedOnDisk && <div className="mt-2 text-[10px] leading-4 text-amber-200/90">It changed since you allowed it to run code, so it is not loaded until you review it again.</div>}
                {expanded === plugin.name && <Details plugin={plugin} />}
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <div className="mb-2 flex items-center gap-2"><Download className="h-3.5 w-3.5 text-sky-200" /><h3 className="text-xs font-medium text-slate-200">Install from GitHub or a folder</h3></div>
        <form className="flex gap-2" onSubmit={event => { event.preventDefault(); if (source.trim()) void install(source.trim(), false).then(plugin => { if (plugin) { setSource(''); setExpanded(plugin.name); } }); }}>
          <input value={source} onChange={event => setSource(event.target.value)} placeholder="owner/repo · owner/repo/plugins/name@tag · https://github.com/… · C:\path\to\skill" className="min-w-0 flex-1 rounded-lg border border-white/[0.09] bg-black/20 px-3 py-2 font-mono text-[11px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-sky-200/30" />
          <button type="button" onClick={() => void browse()} disabled={Boolean(busy)} className={buttonClass} aria-label="Choose a folder"><FolderOpen className="h-3.5 w-3.5" /></button>
          <button type="submit" disabled={Boolean(busy) || !source.trim()} className={primaryClass}>{busy === 'install:' + source.trim() ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Download className="h-3.5 w-3.5" />}Install</button>
        </form>
        <div className="mt-1.5 text-[10px] leading-4 text-slate-600">
          Accepts Claude Code plugins (<code>.claude-plugin/plugin.json</code>), Codex plugins, a folder with a <code>SKILL.md</code>, or a <code>skills/</code> folder. Installing only copies files; you choose which projects use it. For a marketplace repository, add the plugin's folder: <code>owner/repo/plugins/name</code>.
        </div>
      </section>

      {approve && (
        <ApproveDialog
          plugin={approve.plugin}
          again={approve.again}
          busy={busy === 'enable:' + approve.plugin.name}
          onCancel={() => setApprove(null)}
          onApprove={() => void enable(approve.plugin, true, true)}
        />
      )}
    </div>
  );
}
