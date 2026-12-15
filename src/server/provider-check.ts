/**
 * Connecting to OmniRoute (or any OpenAI-compatible provider): find a local
 * OmniRoute, and test a profile step by step so the answer says which part is
 * wrong — the URL, the key or the model — instead of a bare HTTP status.
 */

/** OmniRoute's own default (docs/reference/CLI-TOOLS.md). */
export const OMNIROUTE_DEFAULT_URL = 'http://localhost:20128/v1';
/** What older Alisa versions preset, which OmniRoute does not use. */
export const OMNIROUTE_LEGACY_URL = 'http://127.0.0.1:10009/v1';

/** Where a local OmniRoute is looked for, in order (`localhost` may resolve to ::1 only). */
export function omniRouteCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const custom = (env.ALISA_OMNIROUTE_PROBE || '').split(',').map(value => value.trim()).filter(Boolean);
  return custom.length ? custom : [OMNIROUTE_DEFAULT_URL, 'http://127.0.0.1:20128/v1', OMNIROUTE_LEGACY_URL];
}

interface SavedProfile { id: string; baseURL: string; apiKey: string; model: string }

function originOf(url: string): string | null {
  try { return new URL(url.trim()).origin.toLowerCase(); } catch { return null; }
}

/**
 * What a Test request checks. A blank key field reuses the saved key only of
 * the profile the request names, and only for that profile's own server: a
 * key is never sent to a URL that was just typed. With no URL, the named (or
 * active) profile is tested as saved.
 */
export function testTarget(body: Record<string, unknown>, providers: SavedProfile[], activeId: string): { baseURL: string; apiKey: string; model: string; profile?: SavedProfile } {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const named = text(body.providerId) ? providers.find(provider => provider.id === text(body.providerId)) : undefined;
  const profile = named ?? (text(body.baseURL) ? undefined : providers.find(provider => provider.id === activeId));
  const baseURL = text(body.baseURL) || profile?.baseURL || '';
  const sameServer = Boolean(profile && originOf(baseURL) && originOf(baseURL) === originOf(profile.baseURL));
  return {
    baseURL,
    apiKey: text(body.apiKey) || (sameServer ? profile!.apiKey : ''),
    model: text(body.model) || profile?.model || '',
    profile: sameServer ? profile : undefined,
  };
}

/**
 * Older versions preset OmniRoute to a port it does not use. A preset nobody
 * changed (that URL and no key) moves to `defaultURL`. True when it changed.
 */
export function migrateOmniRoutePreset(providers: { id: string; baseURL: string; apiKey: string }[], defaultURL: string): boolean {
  const preset = providers.find(provider => provider.id === 'omniroute');
  if (!preset || preset.apiKey || preset.baseURL.replace(/\/+$/, '') !== OMNIROUTE_LEGACY_URL || defaultURL === OMNIROUTE_LEGACY_URL) return false;
  preset.baseURL = defaultURL;
  return true;
}

export type CheckCode = 'ok' | 'bad_url' | 'unreachable' | 'auth' | 'not_found' | 'model_missing' | 'model_failed' | 'rate_limited' | 'server_error';

export interface CheckStep {
  id: 'reach' | 'key' | 'model';
  label: string;
  /** null: not checked, because an earlier step failed. */
  ok: boolean | null;
  detail: string;
}

export interface ProviderCheck {
  ok: boolean;
  code: CheckCode;
  message: string;
  hint?: string;
  models: string[];
  steps: CheckStep[];
  latencyMs: number;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** `error.message` (OpenAI style) or the start of the body. */
export function upstreamMessage(text: string): string {
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? parsed?.detail;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 300);
  } catch { /* Not JSON. */ }
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function modelIds(payload: any): string[] {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
  const ids = list.map((item: any) => (typeof item === 'string' ? item : item?.id ?? item?.model ?? item?.name)).filter((id: unknown): id is string => typeof id === 'string' && id.trim() !== '');
  return [...new Set<string>(ids.map((id: string) => id.trim()))];
}

function networkMessage(error: any): string {
  const code = error?.code || error?.cause?.code || '';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'did not answer in time';
  if (/ECONNREFUSED|ConnectionRefused/i.test(`${code} ${error?.message}`)) return 'refused the connection (nothing is listening on that port)';
  if (/ENOTFOUND|EAI_AGAIN/i.test(`${code} ${error?.message}`)) return 'host name was not found';
  return error?.message ? String(error.message).slice(0, 200) : 'could not be reached';
}

/**
 * Test a provider: the endpoint answers, the key is accepted, and the model
 * answers a tiny request (a few tokens). A 429 means the connection and key
 * work but the model is out of quota or rate-limited right now.
 */
export async function checkProvider(options: { baseURL: string; apiKey?: string; model?: string; fetchImpl?: Fetch; timeoutMs?: number }): Promise<ProviderCheck> {
  const started = Date.now();
  const fetchImpl: Fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 15_000;
  const apiKey = options.apiKey?.trim() || '';
  const model = options.model?.trim() || '';
  const steps: CheckStep[] = [
    { id: 'reach', label: 'Endpoint', ok: null, detail: '' },
    { id: 'key', label: 'API key', ok: null, detail: '' },
    { id: 'model', label: 'Model', ok: null, detail: '' },
  ];
  const [reach, key, modelStep] = steps;
  const done = (code: CheckCode, message: string, hint?: string, models: string[] = []): ProviderCheck => ({
    ok: code === 'ok', code, message, hint, models, steps, latencyMs: Date.now() - started,
  });

  let baseURL = options.baseURL.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(baseURL);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('scheme');
  } catch {
    reach.ok = false;
    reach.detail = 'Not an http(s) URL';
    return done('bad_url', `${options.baseURL || '(empty)'} is not a valid API URL.`, 'Use something like http://localhost:20128/v1');
  }
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const keyRefused = (status: number, body: string) => {
    reach.ok = true;
    reach.detail = `${baseURL} answered`;
    key.ok = false;
    key.detail = apiKey ? `Refused (HTTP ${status})` : 'This server needs a key';
    return done('auth', apiKey ? `The API key was refused: ${upstreamMessage(body) || `HTTP ${status}`}` : 'This server needs an API key.', 'Create or copy a key in OmniRoute\'s dashboard (API Manager) and paste it here.');
  };

  // 1. The model list: reachability, and often the key.
  let models: string[] = [];
  let listed = false;
  let response: Response;
  try {
    response = await fetchImpl(`${baseURL}/models`, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch (error) {
    reach.ok = false;
    reach.detail = `${baseURL} ${networkMessage(error)}`;
    return done('unreachable', `Nothing answered at ${baseURL}: ${networkMessage(error)}.`, 'Start OmniRoute (it listens on port 20128 by default) or fix the URL.');
  }
  const listText = await response.text().catch(() => '');
  if (response.status === 401 || response.status === 403) return keyRefused(response.status, listText);
  if (response.ok) {
    try { models = modelIds(JSON.parse(listText)); listed = true; } catch { /* Not a model list; the chat request decides. */ }
  } else if (response.status >= 500) {
    reach.ok = false;
    reach.detail = `HTTP ${response.status}`;
    return done('server_error', `${baseURL} failed: ${upstreamMessage(listText) || `HTTP ${response.status}`}`);
  }
  // 404/405: some gateways have no /models; the chat request below decides.
  reach.ok = true;
  reach.detail = listed ? `${models.length} models listed` : 'Answered (no model list)';

  // 2. One tiny request with the model: proves the key and the model.
  if (!model) {
    key.ok = listed ? true : null;
    key.detail = listed ? 'Accepted for the model list' : '';
    modelStep.detail = 'No model chosen';
    return done(listed ? 'ok' : 'not_found', listed ? `Connected: ${models.length} models available. Choose one.` : `${baseURL} has no model list here.`, listed ? undefined : 'Check that the URL ends with /v1.', models);
  }
  let chat: Response;
  try {
    chat = await fetchImpl(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 8, stream: false }),
      signal: AbortSignal.timeout(Math.max(timeoutMs, 30_000)),
      redirect: 'error',
    });
  } catch (error) {
    reach.ok = false;
    reach.detail = `${baseURL} ${networkMessage(error)}`;
    return done('unreachable', `The model request to ${baseURL} failed: ${networkMessage(error)}.`, undefined, models);
  }
  const chatText = await chat.text().catch(() => '');
  const detail = upstreamMessage(chatText);
  if (chat.status === 401 || chat.status === 403) return { ...keyRefused(chat.status, chatText), models };
  key.ok = true;
  key.detail = apiKey ? 'Accepted' : 'Not needed by this server';
  const known = !listed || models.includes(model);
  if (chat.ok) {
    modelStep.ok = true;
    modelStep.detail = `${model} answered`;
    return done('ok', `Connected: ${model} answered in ${Date.now() - started} ms${listed ? ` · ${models.length} models available` : ''}.`, undefined, models);
  }
  if (chat.status === 429) {
    modelStep.ok = false;
    modelStep.detail = 'Rate-limited or out of quota';
    return done('rate_limited', `The URL and key work, but ${model} is rate-limited or out of quota right now: ${detail || 'HTTP 429'}`, 'Try again later, choose another model, or add fallback models.', models);
  }
  if (chat.status === 404 && !listed && response.status === 404) {
    // Neither /models nor /chat/completions exists: the path is wrong.
    reach.ok = false;
    reach.detail = 'No API at this path';
    key.ok = null;
    key.detail = '';
    return done('not_found', `${baseURL} is not an OpenAI-compatible API (HTTP 404).`, 'Check that the URL ends with /v1.', models);
  }
  if (chat.status === 404 || (chat.status === 400 && /model/i.test(detail)) || !known) {
    modelStep.ok = false;
    modelStep.detail = known ? 'Not served' : 'Not in the model list';
    return done(known ? 'model_failed' : 'model_missing', `The URL and key work, but the model ${model} was not accepted: ${detail || `HTTP ${chat.status}`}`, listed ? 'Pick a model from the list.' : undefined, models);
  }
  modelStep.ok = false;
  modelStep.detail = `HTTP ${chat.status}`;
  return done('server_error', `${model} failed: ${detail || `HTTP ${chat.status}`}`, chat.status >= 500 ? 'The provider behind OmniRoute failed; try again or choose another model.' : undefined, models);
}

export interface DetectedServer {
  baseURL: string;
  /** `auth`: it is running but wants a key. */
  status: 'ok' | 'auth';
  models: number;
}

/** Look for a running OmniRoute at its usual addresses (short timeouts). */
export async function detectOmniRoute(candidates: string[] = omniRouteCandidates(), apiKey = '', fetchImpl: Fetch = (input, init) => fetch(input, init), timeoutMs = 1500): Promise<DetectedServer[]> {
  const found: DetectedServer[] = [];
  const results = await Promise.all(candidates.map(async baseURL => {
    try {
      const response = await fetchImpl(`${baseURL.replace(/\/+$/, '')}/models`, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (response.status === 401 || response.status === 403) return { baseURL, status: 'auth' as const, models: 0 };
      if (!response.ok) return null;
      let count = 0;
      try { count = modelIds(await response.json()).length; } catch { /* A running server without a list. */ }
      return { baseURL, status: 'ok' as const, models: count };
    } catch {
      return null;
    }
  }));
  const seenPorts = new Set<string>();
  for (const result of results) {
    if (!result) continue;
    // localhost and 127.0.0.1 on one port are the same server.
    const port = (() => { try { return new URL(result.baseURL).port; } catch { return result.baseURL; } })();
    if (seenPorts.has(port)) continue;
    seenPorts.add(port);
    found.push(result);
  }
  return found;
}
