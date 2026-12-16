type Profile = { baseURL: string; apiKey?: string };
type Row = Record<string, unknown>;
const object = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);

async function request(profile: Profile, route: string) {
  const url = new URL(profile.baseURL);
  url.search = '';
  url.pathname = url.pathname.replace(/\/(?:api\/)?v1\/?$|\/$/, '') + route.split('?')[0];
  url.search = route.split('?')[1] || '';
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(6500),
    headers: { Accept: 'application/json', ...(profile.apiKey ? { Authorization: 'Bearer ' + profile.apiKey } : {}) },
  });
  if (!response.ok) throw Error('HTTP ' + response.status);
  return await response.json() as unknown;
}

const numeric = (v: unknown) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};
function label(v: unknown) {
  if (typeof v !== 'string' || !v || v.length > 100 || /@|https?:|(?:sk|key|token)[-_]|[a-zA-Z0-9_]{36,}/i.test(v)) return '';
  return v;
}
const rows = (x: unknown) => Array.isArray(x) ? x.filter(object).slice(0, 200) : [];
function date(v: unknown) {
  const n = typeof v === 'number' ? v * (v < 1e12 ? 1000 : 1) : typeof v === 'string' ? Date.parse(v) : NaN;
  return n > 0 && n < 8.64e15 ? new Date(n).toISOString() : null;
}
function pct(value: number) { return Math.min(100, Math.max(0, value)); }
function limit(row: Row, name: string, reset?: unknown) {
  const total = numeric(row.total ?? row.limit ?? row.quotaTotal ?? row.budget ?? row.maxRequests ?? row.quotaLimit);
  const used = numeric(row.used ?? row.quotaUsed ?? row.consumed ?? row.usage ?? row.usedRequests);
  const left = numeric(row.remaining ?? row.remainingRequests);
  const percent = numeric(row.remainingPercentage ?? row.percentRemaining ?? row.remainingPercent ?? row.remaining_percent);
  const spent = numeric(row.usedPercent ?? row.usedPercentage ?? row.percentUsed ?? row.used_percent);
  const remaining = left ?? (total && used != null ? Math.max(0, total - used) : null);
  const unlimited = row.unlimited === true;
  const remainingPct = unlimited ? null : percent != null && percent <= 100 ? percent
    : spent != null && spent <= 100 ? 100 - spent
    : total && remaining != null ? pct(100 * remaining / total) : null;
  return { name: label(row.displayName) || label(name) || 'Quota', total, used, remaining, remainingPct,
    reset: date(row.resetAt ?? row.resetsAt ?? row.reset_at ?? reset), unlimited, seconds: numeric(row.windowSeconds) };
}

export function limits(payload: unknown) {
  const result: ReturnType<typeof limit>[] = [];
  function visit(x: unknown, name: string, depth: number) {
    if (depth > 5 || result.length >= 120) return;
    if (Array.isArray(x)) { x.slice(0,120).forEach((v,i) => visit(v, 'Quota ' + (i+1), depth+1)); return; }
    if (!object(x)) return;
    const item = limit(x, name, object(payload) ? payload.resetDate : null);
    if (item.unlimited || item.remainingPct != null || item.total || item.remaining != null) result.push(item);
    else for (const [key,v] of Object.entries(x)) {
      if (/^(bootstrap|credentials|authorization|apiKeys?|tokens?|meta|settings)$/i.test(key)) continue;
      visit(v, key, depth+1);
    }
  }
  visit(object(payload) ? payload.quotas ?? payload.windows ?? payload : payload, 'Quota', 0);
  return result;
}

function metrics(row: Row) {
  return {
    requests: numeric(row.totalRequests ?? row.requests), tokens: numeric(row.totalTokens),
    input: numeric(row.promptTokens), output: numeric(row.completionTokens), cached: numeric(row.cachedInputTokens),
    cost: numeric(row.totalCost ?? row.cost), success: numeric(row.successRatePct), latency: numeric(row.avgLatencyMs),
    last: date(row.lastUsed ?? row.lastRequest),
  };
}
export function analytics(payload: unknown) {
  if (!object(payload) || !object(payload.summary)) return null;
  const s = payload.summary;
  const group = (data: unknown, key: string) => rows(data).map((row,i) => ({
    name: key === 'account' ? 'Account ' + (i+1) : key === 'apiKey' ? 'Key ' + (i+1) : label(row[key]) || 'Other',
    provider: key === 'model' ? label(row.provider) : '', ...metrics(row),
  }));
  return {
    ...metrics(s), cachedComplete: s.cachedInputTokensComplete === false ? false : undefined, models: numeric(s.uniqueModels), accounts: numeric(s.uniqueAccounts), keys: numeric(s.uniqueApiKeys),
    succeeded: numeric(s.successfulRequests), fallback: numeric(s.fallbackCount), fallbackRate: numeric(s.fallbackRatePct),
    first: date(s.firstRequest), estimated: s.estimated === true || payload.includesFlatRateEstimates === true,
    daily: rows(payload.dailyTrend).map(row => ({ day: date(row.date)?.slice(0,10), ...metrics(row) })),
    groups: { Models: group(payload.byModel,'model'), Providers: group(payload.byProvider,'provider'),
      Accounts: group(payload.byAccount,'account'), Keys: group(payload.byApiKey,'apiKey'), Tiers: group(payload.byServiceTier,'serviceTier') },
    errors: rows(payload.errorBreakdown).map(e => ({ name: label(e.errorType) || 'Other', count: numeric(e.count) })),
  };
}
function speed(row: Row) {
  return { avg: numeric(row.avgTps), last: numeric(row.lastTps), median: numeric(row.medianTps),
    firstToken: numeric(row.avgTtftMs), samples: numeric(row.samples) };
}
export function connection(raw: Row, info: unknown, index: number, error = '') {
  const data = object(info) ? info : {};
  const provider = label(raw.provider) || 'Provider';
  const rates = object(data.speed) ? data.speed : {};
  const credits = object(data.paidCredits) ? data.paidCredits : {};
  const windows = limits({ quotas: data.quotas ?? data.windows ?? [], resetDate: data.resetDate });
  const fallback = limit(raw, 'Quota');
  return {
    provider, index, plan: label(data.plan), status: label(raw.tokenStatus), error,
    reached: data.limitReached === true, incomplete: data.quotasComplete === false,
    fetched: date(data.fetchedAt), credits: numeric(credits.balance), resets: numeric(data.bankedResetCredits),
    unlimitedCredits: credits.unlimited === true, overage: credits.overageLimitReached === true,
    windows: windows.length ? windows : fallback.remainingPct != null || fallback.unlimited ? [fallback] : [],
    speed: speed(rates), models: rows(rates.byModel).map(m => ({ name: label(m.model), ...speed(m) })),
  };
}

const reason = (err: unknown) => err instanceof Error && /^HTTP \d{3}$/.test(err.message) ? err.message : 'Unavailable';
export const lowest = (items: ReturnType<typeof limit>[]) => {
  const values = items.flatMap(item => item.remainingPct == null ? [] : [item.remainingPct]);
  return values.length ? Math.floor(Math.min(...values)) : null;
};
async function loadConnections(profile: Profile) {
  const data = await request(profile, '/api/usage/quota');
  const providers = object(data) ? rows(data.providers) : [];
  if (!providers.length) {
    const windows = limits(data);
    return windows.length ? [{ ...connection({provider:'OmniRoute'}, null, 1), windows }] : [];
  }
  const counts = new Map<string, number>();
  const queue = providers.map((row,i) => {
    const key = label(row.provider);
    const index = (counts.get(key) ?? 0) + 1;
    counts.set(key,index);
    return {row,i,index};
  });
  const result: ReturnType<typeof connection>[] = [];
  async function worker() {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const {row, i, index} = job;
      const id = row.connectionId;
      try {
        const info = typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)
          ? await request(profile, '/api/usage/' + id) : null;
        result[i] = connection(row,info,index);
      } catch (error) { result[i] = connection(row,null,index,reason(error)); }
    }
  }
  await Promise.all(Array.from({length:4},worker));
  return result;
}

// Coalesce concurrent panel opens. Never reuse results across a profile change.
let current = '';
let cache: { time: number; value: Promise<Awaited<ReturnType<typeof loadConnections>>> } | undefined;
function checkProfile(profile: Profile) {
  const identity = JSON.stringify([profile.baseURL,profile.apiKey]);
  if (current !== identity) { current = identity; cache = undefined; }
}
export async function quotaDetails(profile: Profile, period: string, refresh = false) {
  const range = ['1d','7d','30d'].includes(period) ? period : '7d';
  checkProfile(profile);
  const now = Date.now();
  if (!cache || now - cache.time > (refresh ? 5000 : 60000)) {
    cache = { time: now, value: loadConnections(profile) };
  }
  const checked = cache.time;
  const [accounts, usage] = await Promise.allSettled([cache.value,
    request(profile,'/api/usage/analytics?range='+range+'&groupBy=model').then(analytics)]);
  const connections = accounts.status === 'fulfilled' ? accounts.value : [];
  const stats = usage.status === 'fulfilled' ? usage.value : null;
  return {
    range, checked, connections, stats, remaining: lowest(connections.flatMap(c=>c.windows)),
    quotaError: accounts.status === 'rejected' ? reason(accounts.reason) : connections.length ? '' : 'No quota limits reported',
    usageError: usage.status === 'rejected' ? reason(usage.reason) : stats ? '' : 'No usage reported',
  };
}
export type QuotaDetails = Awaited<ReturnType<typeof quotaDetails>>;

export function quotaLeft(payload: unknown) { return lowest(limits(payload)); }

export async function fetchQuota(profile: Profile) {
  checkProfile(profile);
  if (cache && Date.now() - cache.time < 60000) {
    const connections = await cache.value.catch(()=>[]);
    const remaining = lowest(connections.flatMap(c=>c.windows));
    if (remaining !== null) return {remaining,reason:''};
  }
  try {
    const data = await request(profile, '/api/usage/quota');
    const remaining = quotaLeft(data);
    return { remaining, reason: remaining === null ? 'Open details for provider limits' : '' };
  } catch (error) { return {remaining:null, reason:reason(error)}; }
}
