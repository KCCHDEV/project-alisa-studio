import { useEffect, useRef, useState } from 'react';
import { Gauge, RefreshCw, X } from 'lucide-react';
import type { QuotaDetails } from '../../../server/omni-quota';
import { API_BASE } from '../WorktreeTile';

type Account = QuotaDetails['connections'][number];
type Stats = NonNullable<QuotaDetails['stats']>;
const endpoint = API_BASE + '/api/providers/omniroute/quota';
const num = (n: number | null, unit = '') => n == null ? '—' : n.toLocaleString('en-US', {maximumFractionDigits: 2}) + unit;
const cost = (n: number | null) => n == null ? '—' : '$' + n.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 5});
const stamp = (v: string | number | null) => v ? new Date(v).toLocaleString('en-GB', {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'}) : '—';
const names: Record<string,string> = {github:'GitHub', codex:'Codex', gemini:'Gemini', claude:'Claude', antigravity:'Antigravity'};
const provider = (id: string) => names[id] || id;
function tone(value: number | null) {
  return value == null ? '#9eb2cc' : value <= 10 ? '#ff9697' : value <= 30 ? '#f4cd81' : '#8cdbba';
}

function AccountCard({ account: a }: { account: Account }) {
  const s = a.speed;
  return <article className="rounded-lg border border-white/10 bg-[#12233e] p-4">
    <header className="flex flex-wrap items-center gap-2">
      <strong className="text-sm text-[#f4f2e6]">{provider(a.provider)} <span className="text-slate-400">#{a.index}</span></strong>
      {a.plan && <span className="truncate text-xs text-amber-200" title={a.plan}>{a.plan}</span>}
      {a.status && <span className="ml-auto text-[11px] text-slate-400">Token · {a.status}</span>}
    </header>
    {a.reached && <p className="mt-2 text-rose-300">Limit reached</p>}
    {a.incomplete && <p className="mt-2 text-amber-200">Partial quota data</p>}
    {a.error && <p className="mt-3 text-amber-200">Quota unavailable · {a.error}</p>}
    {!a.error && !a.windows.length && <p className="mt-3 text-slate-400">No limits reported</p>}
    {a.windows.map((w,i) => <div key={i} className="mt-3">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate" title={w.name}>{w.name.replaceAll('_',' ')}{w.seconds && w.seconds < 86400 && !w.name.includes('h') ? ' · ' + num(w.seconds/3600, 'h') : ''}</span>
        <strong className="shrink-0 tabular-nums" style={{color:tone(w.remainingPct)}}>{w.unlimited ? 'Unlimited' : w.remainingPct == null ? '—' : num(w.remainingPct, '% left')}</strong>
      </div>
      {w.remainingPct != null && <div className="my-1.5 h-1.5 overflow-hidden rounded-sm bg-[#07152a]">
        <div className="h-full" style={{width:w.remainingPct+'%',background:tone(w.remainingPct)}} />
      </div>}
      <div className="mt-1 flex flex-wrap justify-between gap-1 text-[11px] text-slate-400">
        {!w.unlimited && <span>{num(w.used)} / {num(w.total)} used {w.remaining != null && ' · ' + num(w.remaining) + ' left'}</span>}
        {w.reset && <time dateTime={w.reset} title={new Date(w.reset).toLocaleString()}>Reset {stamp(w.reset)}</time>}
      </div>
    </div>)}
    {(a.resets != null || a.credits != null || a.unlimitedCredits || a.overage) &&
      <div className="mt-3 flex flex-wrap gap-3 text-[11px] text-sky-200">
        {a.resets != null && <span>Reset credits {num(a.resets)}</span>}
        {(a.credits != null || a.unlimitedCredits) && <span>Credits {a.unlimitedCredits ? 'Unlimited' : num(a.credits)}</span>}
        {a.overage && <span>Overage limit reached</span>}
      </div>}
    {(s.avg != null || a.models.length > 0 || a.fetched) &&
      <details className="mt-3 border-t border-white/10 pt-2 text-[11px] text-slate-400">
        <summary className="cursor-pointer text-sky-200">Performance {s.avg != null && ' · ' + num(s.avg,' tokens/s')}</summary>
        <p className="my-2 leading-5">Median {num(s.median)} · Last {num(s.last)} · First token {num(s.firstToken,' ms')} · {num(s.samples)} samples</p>
        {a.models.map((m,i) => <p key={i} className="flex justify-between gap-2 py-1"><span className="truncate">{m.name}</span><span className="shrink-0">{num(m.avg,' tok/s')} · {num(m.firstToken,' ms')}</span></p>)}
        {a.fetched && <p>Source updated {stamp(a.fetched)}</p>}
      </details>}
  </article>;
}

function Usage({ stats: s }: { stats: Stats }) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<keyof Stats['groups']>('Models');
  const [sort, setSort] = useState<'tokens'|'requests'|'cost'>('tokens');
  const data = s.groups[group].filter(r => (r.name + ' ' + r.provider).toLowerCase().includes(query.trim().toLowerCase())).sort((a,b) => (b[sort] ?? 0) - (a[sort] ?? 0));
  const max = Math.max(1,...s.daily.map(d => d.tokens ?? 0));
  return <div className="space-y-4">
    <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
      {[
        ['Requests',num(s.requests),num(s.succeeded)+' successful'],
        ['Tokens',num(s.tokens),num(s.input)+' in · '+num(s.output)+' out'],
        ['Reported cost',cost(s.cost),s.estimated ? 'Includes estimates' : 'OmniRoute'],
        ['Success rate',num(s.success,'%'),num(s.latency,' ms')+' avg latency'],
      ].map(([key,value,hint]) => <div key={key} className="rounded-lg border border-white/10 bg-[#12233e] p-3">
        <p className="text-slate-400">{key}</p><strong className="my-1 block text-lg text-amber-100">{value}</strong><small className="text-slate-300">{hint}</small>
      </div>)}
    </div>
    <div className="flex flex-wrap gap-x-5 gap-y-2 text-slate-300">
      <span>{num(s.models)} models</span><span>{num(s.accounts)} accounts</span><span>{num(s.keys)} {s.keys === 1 ? 'key' : 'keys'}</span>
      <span>{num(s.cached)} cached input tokens</span><span>Fallbacks {num(s.fallback)} · {num(s.fallbackRate,'%')}</span>
    </div>
    {s.cachedComplete === false && <p className="text-[11px] text-amber-200">Cached token counts are incomplete for this period.</p>}
    {!!s.daily.length && <details open className="rounded-lg border border-white/10 bg-[#101e35] p-3">
      <summary className="cursor-pointer font-semibold text-sky-200">Daily usage · {stamp(s.first)} – {stamp(s.last)}</summary>
      <div className="mt-2 max-h-44 overflow-auto tabular-nums">
        {s.daily.map((d,i) => <div key={i} className="flex items-center gap-3 py-1 text-[11px]">
          <span className="w-20">{d.day}</span>
          <span className="h-2 flex-1 bg-[#07152a]"><span className="block h-full bg-sky-300" style={{width:100*(d.tokens ?? 0)/max+'%'}} /></span>
          <span className="w-20 text-right">{num(d.requests)} req</span>
          <span className="w-28 text-right">{num(d.tokens)} tokens</span><span className="w-20 text-right">{cost(d.cost)}</span>
        </div>)}
      </div>
    </details>}
    <div className="flex flex-wrap gap-1">
      {(Object.keys(s.groups) as (keyof Stats['groups'])[]).map(g => <button key={g} aria-pressed={g === group} className="quota-choice" onClick={() => { setGroup(g); setQuery(''); }}>{g}</button>)}
      <input type="search" aria-label="Search usage" placeholder="Search…" value={query} onChange={e=>setQuery(e.target.value)}
        className="ml-auto w-36 rounded border border-white/10 bg-[#101e35] px-2 py-1" />
      <select aria-label="Sort usage" className="rounded border border-white/10 bg-[#12233e] px-2" value={sort} onChange={e => setSort(e.target.value as typeof sort)}>
        <option value="tokens">Most tokens</option><option value="requests">Most requests</option><option value="cost">Highest cost</option>
      </select>
    </div>
    <div className="overflow-auto">
      <table className="w-full whitespace-nowrap text-right text-[11px] tabular-nums">
        <thead><tr>{[group,'Requests','Input','Output','Cached','Tokens','Cost','Success','Avg ms','Last used'].map(v => <th key={v} className="p-2 text-slate-400 first:text-left">{v}</th>)}</tr></thead>
        <tbody>{data.map((r,i) => <tr key={i} className="border-t border-white/10 hover:bg-white/5">
          <td className="p-2 text-left text-slate-100">{r.name}<div className="text-slate-400">{r.provider}</div></td>
          {[num(r.requests),num(r.input),num(r.output),num(r.cached),num(r.tokens),cost(r.cost),num(r.success,'%'),num(r.latency),stamp(r.last)].map((v,j) => <td className="p-2" key={j}>{v}</td>)}
        </tr>)}</tbody>
      </table>
      {!data.length && <p className="p-2">No matching usage.</p>}
    </div>
    {!!s.errors.length && <div className="flex flex-wrap gap-3 text-rose-200">Errors {s.errors.map((e,i) => <span key={i}>{e.name} · {num(e.count)}</span>)}</div>}
  </div>;
}

export function Quota() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open,setOpen] = useState(false);
  const [usage,setUsage] = useState(false);
  const [range,setRange] = useState('7d');
  const [filter,setFilter] = useState('');
  const [data,setData] = useState<QuotaDetails>();
  const [remaining,setRemaining] = useState<number | null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [version,refresh] = useState(0);
  const manual = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function load() {
      if (document.hidden || loading) return;
      loading = true;
      if (open) { setBusy(true); setError(''); }
      const query = open ? '?details=1&range=' + range + (manual.current ? '&refresh=1' : '') : '';
      manual.current = false;
      try {
        const res = await fetch(endpoint + query, { signal: controller.signal });
        const result = await res.json();
        if (controller.signal.aborted) return;
        if (!res.ok || result.error || (open && !Array.isArray(result.connections))) throw Error();
        if (open) setData(result);
        setRemaining(result.remaining ?? null);
      } catch {
        if (!controller.signal.aborted) {
          setRemaining(null);
          setData(undefined);
          setError('Could not load OmniRoute. Check the provider in Settings and refresh.');
        }
      } finally {
        loading = false;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void load();
    const interval = setInterval(load,60000);
    document.addEventListener('visibilitychange',load);
    return () => { controller.abort(); clearInterval(interval); document.removeEventListener('visibilitychange',load); };
  },[open,range,version]);
  useEffect(() => {
    const show = () => { dialog.current?.showModal(); setOpen(true); };
    window.addEventListener('alisa:quota',show);
    return () => window.removeEventListener('alisa:quota',show);
  },[]);
  const accounts = data?.connections || [];
  const selected = accounts.some(a => a.provider === filter) ? filter : '';
  const visible = accounts.filter(a => !selected || selected === a.provider);
  const available = visible.filter(a => a.windows.length);
  const percentages = visible.flatMap(a => a.windows.flatMap(w => w.remainingPct == null ? [] : [w.remainingPct]));
  const minimum = percentages.length ? Math.min(...percentages) : null;
  return <>
    <button type="button" aria-haspopup="dialog" aria-label="OmniRoute quota details"
      title="View quota and usage · Lowest reported remaining limit"
      onClick={() => { dialog.current?.showModal(); setOpen(true); }}
      className="mx-2 flex items-center gap-2 rounded px-2 text-[11px] hover:bg-white/10">
      <Gauge size={14} className="text-amber-200" /> OmniRoute · Quota
      {remaining != null && <span style={{color:tone(remaining)}}>{remaining}% min</span>}
    </button>
    <dialog ref={dialog} onClose={() => { setOpen(false); setUsage(false); setFilter(''); setData(undefined); }}
      onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}
      aria-labelledby="quota-heading" className="studio-quota">
      {open && <div className="flex h-full min-h-0 flex-col">
        <header className="flex items-center gap-3 border-b border-white/10 px-5 py-4" data-studio-art="observatory">
          <Gauge className="text-amber-200" size={22} />
          <div className="mr-auto"><h2 id="quota-heading" className="text-base font-semibold text-amber-50">OmniRoute</h2>
            <p className="text-[11px] text-slate-300">{busy ? 'Updating…' : data ? 'Quota checked ' + stamp(data.checked) + ' · Local time' : 'Quota & usage'}</p>
          </div>
          <button className="studio-button" disabled={busy} onClick={() => { manual.current = true; refresh(n=>n+1); }}><RefreshCw size={13} className={busy ? 'animate-spin' : ''} /> Refresh</button>
          <button aria-label="Close quota" className="studio-button" onClick={() => dialog.current?.close()}><X size={16} /></button>
        </header>
        <div className="flex flex-wrap gap-1 border-b border-white/10 px-5 py-2">
          <button className="quota-choice" aria-pressed={!usage} onClick={() => setUsage(false)}>Quota {accounts.length || ''}</button>
          <button className="quota-choice" aria-pressed={usage} onClick={() => setUsage(true)}>Usage & cost</button>
          {usage && <div className="ml-auto flex gap-1">{['1d','7d','30d'].map(d=><button key={d} aria-pressed={range===d} className="quota-choice" onClick={()=>setRange(d)}>{d}</button>)}</div>}
        </div>
        <div key={usage ? 'usage':'quota'} className="tab-scroll min-h-0 flex-1 overflow-auto p-5">
          {error && <p role="alert" className="mb-3 text-amber-200">{error}</p>}
          {(!data || (usage && data.range !== range)) && busy && <p role="status">Loading OmniRoute data…</p>}
          {data && (usage ? data.range === range && (data.stats ? <Usage stats={data.stats} /> : <p>Usage · {data.usageError}</p>) :
            <>
              {data.quotaError ? <p>Quota · {data.quotaError}</p> : <>
                <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-slate-300">
                  <strong className="text-slate-100">{available.length} / {visible.length} connections reported limits</strong>
                  {minimum != null && <span style={{color:tone(minimum)}}>Lowest remaining · {num(minimum)}%</span>}
                  <span className="ml-auto text-[11px] text-slate-400">Live limits · each window resets separately</span>
                </div>
                <div className="mb-4 flex flex-wrap gap-1">
                  {['',...new Set(accounts.map(a=>a.provider))].map(id=><button className="quota-choice" key={id}
                    aria-pressed={selected===id} onClick={()=>setFilter(id)}>{id ? provider(id)+' · '+accounts.filter(a=>a.provider===id).length : 'All'}</button>)}
                </div>
                <div className="grid items-start gap-3 md:grid-cols-2">
                  {visible.map(a => <AccountCard key={a.provider+a.index} account={a} />)}
                </div>
              </>}
            </>)}
        </div>
      </div>}
    </dialog>
  </>;
}
