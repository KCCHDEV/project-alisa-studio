import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, CircleAlert, CircleCheck, CircleDashed, Loader2, Plus, Radar, RefreshCcw, Route, Wifi, X } from 'lucide-react';
import { coreApi, coreAvailable, type AgentsView } from '../core-api';
import { groupModels } from '../model-groups';

/** A provider profile as `/api/config` shows it (no key). */
export interface EditableProvider {
  id: string;
  name: string;
  baseURL: string;
  model: string;
  isPreset?: boolean;
  hasKey?: boolean;
  apiKeyMasked?: string;
  fallbackModels?: string[];
}

interface CheckStep { id: 'reach' | 'key' | 'model'; label: string; ok: boolean | null; detail: string }
interface ProviderCheck {
  ok: boolean;
  code: string;
  message: string;
  hint?: string;
  models: string[];
  steps: CheckStep[];
  latencyMs: number;
}
interface DetectedServer { baseURL: string; status: 'ok' | 'auth'; models: number }

type Api = <T>(path: string, init?: RequestInit) => Promise<T>;

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const input = 'w-full rounded-xl border border-white/[0.09] bg-black/20 px-3 py-2.5 text-xs text-slate-200 outline-none focus:border-sky-200/30';
const label = 'mb-1.5 block text-[10px] uppercase tracking-[0.15em] text-slate-600';
const button = 'flex items-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/[0.06] disabled:opacity-40';

/**
 * One provider profile: connection (find a local OmniRoute, key, step-by-step
 * test), the model and its fallbacks, and whether every agent Alisa starts
 * goes through it.
 */
export default function ProviderEditor(props: {
  api: Api;
  provider: EditableProvider | null;
  activeProviderId: string;
  /** Models already known for this provider (from the model menu). */
  knownModels: string[];
  onSaved: (config: any, providerId: string, models: string[]) => void;
  onNotice: (message: string) => void;
}) {
  const { api, provider, onSaved, onNotice } = props;
  const [name, setName] = useState(provider?.name ?? '');
  const [baseURL, setBaseURL] = useState(provider?.baseURL ?? '');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(provider?.model ?? '');
  const [fallbacks, setFallbacks] = useState<string[]>(provider?.fallbackModels ?? []);
  const [fallbackDraft, setFallbackDraft] = useState('');
  const [models, setModels] = useState<string[]>(props.knownModels);
  const [modelQuery, setModelQuery] = useState('');
  const [check, setCheck] = useState<ProviderCheck | null>(null);
  const [checkedFor, setCheckedFor] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [detected, setDetected] = useState<DetectedServer[] | null>(null);
  const [agents, setAgents] = useState<AgentsView | null>(null);
  const [agentsError, setAgentsError] = useState('');
  const isOmniRoute = provider?.id === 'omniroute' || /omniroute|:20128\b/i.test(`${name} ${baseURL}`);

  useEffect(() => { if (props.knownModels.length) setModels(previous => (previous.length ? previous : props.knownModels)); }, [props.knownModels]);

  const loadAgents = useCallback(async () => {
    if (!coreAvailable()) return;
    try { setAgents(await coreApi.agentsRouting()); setAgentsError(''); } catch (error) { setAgentsError(errorText(error)); }
  }, []);
  useEffect(() => { void loadAgents(); }, [loadAgents]);

  /** The test result belongs to exactly what is in the form now. */
  const formKey = `${baseURL.trim()}|${apiKey.trim()}|${model.trim()}`;
  const testPassed = Boolean(check?.ok && checkedFor === formKey);

  const runCheck = async () => {
    setBusy('test');
    setNotice('');
    try {
      const result = await api<ProviderCheck>('/api/provider/test', { method: 'POST', body: JSON.stringify({ providerId: provider?.id, baseURL, apiKey, model }) });
      setCheck(result);
      setCheckedFor(formKey);
      if (result.models.length) setModels(result.models);
    } catch (error) {
      setCheck({ ok: false, code: 'error', message: errorText(error), models: [], steps: [], latencyMs: 0 });
    } finally {
      setBusy('');
    }
  };

  const detect = async () => {
    setBusy('detect');
    try {
      const data = await api<{ found: DetectedServer[]; defaultURL: string }>('/api/providers/detect');
      setDetected(data.found);
      const first = data.found[0];
      if (first) setBaseURL(first.baseURL);
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setBusy('');
    }
  };

  const save = async (setActive: boolean) => {
    setBusy(setActive ? 'use' : 'save');
    try {
      const data = await api<{ config: { providers: EditableProvider[]; activeProviderId: string } }>('/api/providers/save', {
        method: 'POST',
        body: JSON.stringify({ id: provider?.id, name, baseURL, apiKey, model, fallbackModels: fallbacks, setActive }),
      });
      const saved = data.config.providers.find(item => item.id === provider?.id)
        ?? data.config.providers.find(item => item.name === name.trim() && item.baseURL === baseURL.trim().replace(/\/+$/, ''));
      setApiKey('');
      // A passing test of what was just saved still counts, now with the key saved.
      setCheckedFor(previous => (previous === formKey ? `${baseURL.trim()}||${model.trim()}` : previous));
      setNotice(setActive ? 'Saved and in use' : 'Saved');
      onSaved(data.config, saved?.id ?? '', models);
      void loadAgents();
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setBusy('');
    }
  };

  const addFallback = (id: string) => {
    const value = id.trim();
    if (!value || value === model.trim() || fallbacks.includes(value) || fallbacks.length >= 6) return;
    setFallbacks([...fallbacks, value]);
    setFallbackDraft('');
  };
  const moveFallback = (index: number, delta: number) => {
    const next = [...fallbacks];
    const [item] = next.splice(index, 1);
    next.splice(Math.max(0, Math.min(next.length, index + delta)), 0, item);
    setFallbacks(next);
  };

  const routing = agents?.routing;
  const routedHere = Boolean(routing?.enabled && provider && (routing.providerId === provider.id || (!routing.providerId && provider.id === props.activeProviderId)));
  const saveRouting = async (enabled: boolean, patch: Partial<NonNullable<typeof routing>> = {}) => {
    if (!routing || !provider) return;
    setBusy('agents');
    try {
      const next = await coreApi.saveAgentsRouting({ ...routing, ...patch, enabled, providerId: provider.id, model: patch.model ?? (routing.model || '') });
      setAgents(next);
      setAgentsError('');
      onNotice(enabled ? `Agents started by Alisa now go through ${provider.name}` : 'Agents started by Alisa use their own accounts again');
    } catch (error) {
      setAgentsError(errorText(error));
    } finally {
      setBusy('');
    }
  };

  const groups = useMemo(() => groupModels(models, modelQuery), [models, modelQuery]);
  const shown = groups.reduce((sum, group) => sum + group.models.length, 0);

  return (
    <div className="space-y-4">
      {isOmniRoute && (
        <div className="rounded-xl border border-sky-300/15 bg-sky-300/[0.05] p-3 text-[11px] leading-5 text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-sky-100">OmniRoute on this computer</span>
            <div className="flex-1" />
            <button type="button" onClick={() => void detect()} disabled={Boolean(busy)} className={button}>{busy === 'detect' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Radar className="h-3.5 w-3.5" />}Find it</button>
          </div>
          {detected === null && <div className="mt-1 text-slate-400">Looks on port 20128 (OmniRoute's default). Create a key in OmniRoute's dashboard → API Manager, paste it below, then Test.</div>}
          {detected && !detected.length && <div className="mt-1 text-amber-200">Nothing is running on 20128. Start OmniRoute (for example <code>npx omniroute</code>), then Find it again.</div>}
          {detected?.map(server => (
            <div key={server.baseURL} className="mt-1 flex items-center gap-2 text-slate-300">
              <CircleCheck className="h-3.5 w-3.5 text-emerald-300" />
              <span className="font-mono">{server.baseURL}</span>
              <span className="text-slate-500">{server.status === 'auth' ? 'running · needs your key' : `running · ${server.models} models`}</span>
            </div>
          ))}
        </div>
      )}

      <div><label className={label}>Name</label><input value={name} onChange={event => setName(event.target.value)} placeholder="Local gateway" className={input} /></div>
      <div><label className={label}>OpenAI-compatible base URL</label><input value={baseURL} onChange={event => setBaseURL(event.target.value)} placeholder="http://localhost:20128/v1" className={input + ' font-mono'} /></div>
      <div>
        <label className={label}>API key</label>
        <input type="password" autoComplete="off" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={provider?.hasKey ? `${provider.apiKeyMasked} · leave blank to keep` : 'sk-…'} className={input + ' font-mono'} />
        <div className="mt-1 text-[10px] text-slate-600">Kept in Alisa's settings file on this computer. Agents get it only in their own process.</div>
      </div>

      <div>
        <label className={label}>Model</label>
        <div className="flex items-center gap-2">
          <input value={model} onChange={event => setModel(event.target.value)} placeholder="auto/best-coding" className={input + ' min-w-0 flex-1 font-mono'} />
          <button type="button" onClick={() => void runCheck()} disabled={Boolean(busy) || !baseURL} aria-label="Load the model list" title="Load the model list" className="rounded-xl border border-white/[0.09] p-2.5 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200 disabled:opacity-40"><RefreshCcw className={'h-3.5 w-3.5 ' + (busy === 'test' ? 'alisa-spinner' : '')} /></button>
        </div>
        {models.length > 0 && (
          <div className="mt-2 rounded-xl border border-white/[0.07] bg-black/15">
            <input value={modelQuery} onChange={event => setModelQuery(event.target.value)} placeholder={`Search ${models.length} models`} className="w-full border-b border-white/[0.06] bg-transparent px-3 py-2 text-[11px] text-slate-200 outline-none placeholder:text-slate-600" />
            <div className="max-h-48 overflow-y-auto p-1.5">
              {groups.map(group => (
                <div key={group.id} className="mb-1">
                  <div className="px-1.5 py-1 text-[9px] uppercase tracking-[0.16em] text-slate-600">{group.label} · {group.models.length}</div>
                  <div className="flex flex-wrap gap-1">
                    {group.models.slice(0, 60).map(id => (
                      <span key={id} className={'flex items-center rounded-md border text-[10px] ' + (id === model ? 'border-sky-300/30 bg-sky-300/10 text-sky-100' : 'border-white/[0.07] text-slate-400')}>
                        <button type="button" onClick={() => setModel(id)} className="px-1.5 py-0.5 font-mono hover:text-slate-100">{id}</button>
                        {id !== model && !fallbacks.includes(id) && <button type="button" title="Add as a fallback" aria-label={`Add ${id} as a fallback`} onClick={() => addFallback(id)} className="border-l border-white/[0.07] px-1 py-0.5 text-slate-600 hover:text-sky-200"><Plus className="h-2.5 w-2.5" /></button>}
                      </span>
                    ))}
                    {group.models.length > 60 && <span className="px-1.5 text-[10px] text-slate-600">+{group.models.length - 60} more · search</span>}
                  </div>
                </div>
              ))}
              {!shown && <div className="px-1.5 py-1 text-[10px] text-slate-600">No model matches.</div>}
            </div>
          </div>
        )}
      </div>

      <div>
        <label className={label}>If the model fails, switch to</label>
        <div className="space-y-1">
          {fallbacks.map((id, index) => (
            <div key={id} className="flex items-center gap-1.5 rounded-lg border border-white/[0.07] bg-black/15 px-2 py-1 font-mono text-[11px] text-slate-300">
              <span className="w-4 text-right text-[10px] text-slate-600">{index + 1}</span>
              <span className="min-w-0 flex-1 truncate">{id}</span>
              <button type="button" aria-label="Move up" disabled={index === 0} onClick={() => moveFallback(index, -1)} className="p-0.5 text-slate-600 hover:text-slate-200 disabled:opacity-30"><ArrowUp className="h-3 w-3" /></button>
              <button type="button" aria-label="Move down" disabled={index === fallbacks.length - 1} onClick={() => moveFallback(index, 1)} className="p-0.5 text-slate-600 hover:text-slate-200 disabled:opacity-30"><ArrowDown className="h-3 w-3" /></button>
              <button type="button" aria-label={`Remove ${id}`} onClick={() => setFallbacks(fallbacks.filter(item => item !== id))} className="p-0.5 text-slate-600 hover:text-rose-200"><X className="h-3 w-3" /></button>
            </div>
          ))}
          {fallbacks.length < 6 && (
            <form className="flex gap-1.5" onSubmit={event => { event.preventDefault(); addFallback(fallbackDraft); }}>
              <input value={fallbackDraft} onChange={event => setFallbackDraft(event.target.value)} placeholder="model id, or + in the list above" className={input + ' py-1.5 font-mono'} />
              <button type="submit" disabled={!fallbackDraft.trim()} className={button + ' py-1.5'}><Plus className="h-3.5 w-3.5" />Add</button>
            </form>
          )}
        </div>
        <div className="mt-1 text-[10px] leading-4 text-slate-600">After two failed tries with quota, rate-limit or provider errors (or at once if the model is not served), Alisa's chat moves to the next model and shows it in the status line. It tries the first model again after 5 minutes. Save to keep the list.</div>
      </div>

      {check && (
        <div className={'rounded-xl border px-3 py-2.5 text-xs ' + (check.ok ? 'border-emerald-300/15 bg-emerald-300/[0.05]' : 'border-rose-300/15 bg-rose-300/[0.05]')}>
          <div className={'flex items-start gap-2 ' + (check.ok ? 'text-emerald-200' : 'text-rose-200')}>
            {check.ok ? <CircleCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
            <span className="min-w-0 break-words">{check.message}</span>
          </div>
          {check.steps.length > 0 && (
            <div className="mt-2 grid gap-1 sm:grid-cols-3">
              {check.steps.map(step => (
                <div key={step.id} className="flex items-start gap-1.5 text-[10px] leading-4">
                  {step.ok === true ? <CircleCheck className="mt-0.5 h-3 w-3 shrink-0 text-emerald-300" /> : step.ok === false ? <CircleAlert className="mt-0.5 h-3 w-3 shrink-0 text-rose-300" /> : <CircleDashed className="mt-0.5 h-3 w-3 shrink-0 text-slate-600" />}
                  <span><span className="text-slate-300">{step.label}</span>{step.detail ? <span className="text-slate-500"> · {step.detail}</span> : null}</span>
                </div>
              ))}
            </div>
          )}
          {check.hint && <div className="mt-1.5 text-[10px] text-slate-400">{check.hint}</div>}
        </div>
      )}
      {notice && <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 py-2 text-xs text-slate-300">{notice}</div>}

      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void runCheck()} disabled={Boolean(busy) || !baseURL} className={button}>{busy === 'test' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Wifi className="h-3.5 w-3.5" />} Test</button>
        <button type="button" onClick={() => void save(false)} disabled={Boolean(busy) || !name || !baseURL || !model} className={button}>Save</button>
        <button type="button" onClick={() => void save(true)} disabled={Boolean(busy) || !name || !baseURL || !model} className="rounded-xl bg-sky-300 px-3 py-2 text-xs font-semibold text-[#13202f] hover:bg-sky-200 disabled:opacity-40">Save & use</button>
      </div>

      {provider && coreAvailable() && routing && (
        <div className={'rounded-xl border p-3 ' + (routedHere ? 'border-violet-300/20 bg-violet-300/[0.05]' : 'border-white/[0.08] bg-black/15')}>
          <div className="flex items-start gap-2">
            <Route className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-200" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-slate-100">Every agent through {provider.name}</div>
              <div className="mt-0.5 text-[10px] leading-4 text-slate-500">Claude Code, Codex and OpenCode that Alisa starts (agent tabs and runs, in every project) use this provider and its key. Only those processes: a <code>claude</code>, <code>codex</code> or <code>opencode</code> you start yourself keeps its own account. A project's own Claude Code setting still wins.</div>
            </div>
            {routedHere
              ? <button type="button" disabled={Boolean(busy)} onClick={() => void saveRouting(false)} className={button + ' py-1.5'}>{busy === 'agents' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : null}Turn off</button>
              : <button type="button" disabled={Boolean(busy) || !testPassed || Boolean(apiKey.trim()) || baseURL.trim().replace(/\/+$/, '') !== provider.baseURL} title={!testPassed ? 'Test this provider first' : apiKey.trim() || baseURL.trim().replace(/\/+$/, '') !== provider.baseURL ? 'Save first' : undefined} onClick={() => void saveRouting(true, { model: model.trim() === provider.model ? '' : model.trim() })} className="flex items-center gap-1.5 rounded-xl bg-violet-300 px-3 py-1.5 text-xs font-semibold text-[#1d1530] hover:bg-violet-200 disabled:opacity-40">{busy === 'agents' ? <Loader2 className="h-3.5 w-3.5 alisa-spinner" /> : <Route className="h-3.5 w-3.5" />}Turn on</button>}
          </div>
          {!routedHere && !testPassed && <div className="mt-1.5 text-[10px] text-slate-600">Test passes first, then save; agents should not start against a broken gateway.</div>}
          {routedHere && (
            <div className="mt-2 grid gap-1.5 text-[10px] text-slate-400">
              <div className="flex flex-wrap gap-3">
                {(['claude', 'codex', 'opencode'] as const).map(agent => (
                  <label key={agent} className="flex items-center gap-1.5">
                    <input type="checkbox" checked={routing[agent]} disabled={Boolean(busy)} onChange={event => void saveRouting(true, { [agent]: event.target.checked })} />
                    {agent === 'claude' ? 'Claude Code' : agent === 'codex' ? 'Codex' : 'OpenCode'}
                  </label>
                ))}
              </div>
              <div>Model for agents: <span className="font-mono text-slate-300">{agents?.model || provider.model}</span>{routing.claude ? <> · Claude Code via {routing.claudeMode === 'direct' ? "OmniRoute's Anthropic endpoint" : "Alisa's bridge"}</> : null}</div>
              {agents?.error && <div className="text-rose-200">{agents.error}</div>}
            </div>
          )}
          {agentsError && <div className="mt-1.5 text-[10px] text-rose-200">{agentsError}</div>}
        </div>
      )}
    </div>
  );
}
