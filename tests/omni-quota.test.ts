import { test, expect } from 'bun:test';
import { quotaLeft, fetchQuota, quotaDetails, connection, analytics } from '../src/server/omni-quota.ts';

test('quota reports the lowest remaining limit and preserves zero', () => {
  expect(quotaLeft({ quotas: [{ used: 15, limit: 20 }, { remainingPercent: 70 }] })).toBe(25);
  expect(quotaLeft({ windows: { weekly: { used_percent: 100 } } })).toBe(0);
  expect(quotaLeft({ limit: 0, remaining: 0 })).toBeNull();
  expect(quotaLeft({ error: 'auth' })).toBeNull();
});

test('uses configured prefix and returns only the quota', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    if (new URL(req.url).pathname !== '/router/api/usage/quota') return new Response('', {status:404});
    if (req.headers.get('authorization') !== 'Bearer test') return new Response('', {status:401});
    return Response.json({ apiKey: 'private', quota: { remaining: 17, limit: 20 } });
  }});
  try {
    const baseURL = server.url + 'router/v1/';
    expect(await fetchQuota({baseURL, apiKey:'test'})).toEqual({remaining:85, reason:''});
    expect(await fetchQuota({baseURL})).toEqual({remaining:null, reason:'HTTP 401'});
  } finally { server.stop(true); }
});

test('provider quota details preserve independent windows, reset and unlimited states', () => {
  const a = connection({provider:'codex', tokenStatus:'valid'}, {
    quotas: {
      session:{used:23,total:100,remaining:77,windowSeconds:18000, resetAt:'2026-12-17T10:00:00Z'},
      weekly:{remainingPercentage:0,used:100,total:100},
      premium:{unlimited:true, remainingPercentage:0},
    },
    speed:{avgTps:23,byModel:[{model:'test',samples:2}]},
  },1);
  expect(a.windows.map(w=>w.remainingPct)).toEqual([77,0,null]);
  expect(a.windows[0].reset).toBe('2026-12-17T10:00:00.000Z');
  expect(a.windows[2].unlimited).toBe(true);
  expect(a.models[0].samples).toBe(2);
  expect(quotaLeft({providers:[{quotaUsed:5,quotaTotal:20}]})).toBe(75);
});

test('analytics and connection details never forward key or account metadata', () => {
  const usage = analytics({
    summary:{totalRequests:10,totalCost:0,successRatePct:'90.00',cachedInputTokensComplete:false},
    byAccount:[{account:'private@example.com',requests:5}],
    byApiKey:[{apiKey:'private',apiKeyId:'private',apiKeyName:'private'}],
    byModel:[{model:'dev',provider:'test',successRatePct:'87.50'}],
    dailyTrend:[{date:'2026-12-10',totalTokens:50}],
  });
  const a = connection({name:'private',provider:'test',connectionId:'private'}, {
    plan:'private@example.com',bootstrap:{account_email:'private@example.com'},quotas:{day:{used:7,total:20}},
  },1);
  expect(JSON.stringify([usage,a])).not.toContain('private');
  expect(usage?.cost).toBe(0);
  expect(usage?.groups.Models[0].success).toBe(87.5);
  expect(usage?.daily[0].tokens).toBe(50);
  expect(usage?.cachedComplete).toBe(false);
});

test('failed providers do not hide working ones, and range changes reuse account calls', async () => {
  let calls = 0;
  const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
    const url = new URL(req.url);
    if (req.headers.get('authorization') !== 'Bearer test') return new Response('',{status:401});
    if (url.pathname === '/prefix/api/usage/quota') return Response.json({providers:[
      {provider:'codex',connectionId:'conn-1'}, {provider:'gemini',connectionId:'conn-2'},
    ]});
    if (url.pathname === '/prefix/api/usage/analytics') return Response.json({summary:{totalRequests:url.searchParams.get('range') === '30d' ? 90 : 10}});
    if (url.pathname === '/prefix/api/usage/conn-1') {
      calls++;
      return Response.json({quotas:{daily:{total:100,used:28}}});
    }
    return new Response('private error',{status:400});
  }});
  try {
    const profile={baseURL:server.url+'prefix/v1/',apiKey:'test'};
    const a=await quotaDetails(profile,'7d');
    expect(a.connections[1].error).toBe('HTTP 400');
    expect(a.remaining).toBe(72);
    expect(a.stats?.requests).toBe(10);
    expect((await quotaDetails(profile,'30d')).stats?.requests).toBe(90);
    expect((await fetchQuota(profile)).remaining).toBe(72);
    expect(calls).toBe(1);
    expect((await quotaDetails({...profile,apiKey:'changed'},'7d')).quotaError).toBe('HTTP 401');
  } finally { server.stop(true); }
});
