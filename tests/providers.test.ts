import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('Provider switcher API: list, switch, add custom, test, and delete', async () => {
  const root = mkdtempSync(join(tmpdir(), 'alisa-providers-'));
  
  // Mock LLM server providing /models
  const seenAuth: string[] = [];
  const strangerAuth: string[] = [];
  const stranger = Bun.serve({
    port: 0,
    fetch(req) {
      strangerAuth.push(req.headers.get('authorization') ?? '');
      return Response.json({ data: [{ id: 'mock-model-1' }] });
    },
  });
  const mockLLM = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seenAuth.push(req.headers.get('authorization') ?? '');
      if (url.pathname.endsWith('/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'mock-model-1', context_length: 131072 }, { id: 'mock-model-2' }]
        }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('Not found', { status: 404 });
    }
  });

  const portProbe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = portProbe.port!;
  portProbe.stop(true);

  const child = Bun.spawn([process.execPath, resolve('src/server/index.ts')], {
    env: { ...process.env, PORT: String(port), ALISA_CONFIG_DIR: root },
    stdout: 'ignore',
    stderr: 'pipe'
  });
  const base = `http://127.0.0.1:${port}`;

  try {
    let connected = false;
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(`${base}/api/config`)).ok) {
          connected = true;
          break;
        }
      } catch {}
      await Bun.sleep(50);
    }
    expect(connected).toBe(true);

    // 1. Initial config should list default providers including OmniRoute
    const cfgRes = await fetch(`${base}/api/config`);
    const cfg = await cfgRes.json() as any;
    expect(Array.isArray(cfg.providers)).toBe(true);
    expect(cfg.providers.some((p: any) => p.id === 'omniroute')).toBe(true);
    expect(cfg.providers.some((p: any) => p.id === 'openrouter')).toBe(true);
    expect(cfg.activeProviderId).toBe('omniroute');
    expect(cfg.yoloMode).toBe(false);

    // 1b. YOLO mode is an explicit, persisted app setting
    const yoloRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yoloMode: true }),
    });
    const yoloData = await yoloRes.json() as any;
    expect(yoloRes.status).toBe(200);
    expect(yoloData.success).toBe(true);
    expect(yoloData.config.yoloMode).toBe(true);

    // 2. Switch provider to OpenRouter
    const switchRes = await fetch(`${base}/api/providers/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'openrouter' }),
    });
    const switchData = await switchRes.json() as any;
    expect(switchData.success).toBe(true);
    expect(switchData.config.activeProviderId).toBe('openrouter');
    expect(switchData.config.baseURL).toBe('https://openrouter.ai/api/v1');

    // 3. Test provider endpoint against mockLLM
    const testRes = await fetch(`${base}/api/provider/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseURL: mockLLM.url.toString() }),
    });
    const testData = await testRes.json() as any;
    expect(testRes.status).toBe(200);
    expect(testData.ok).toBe(true);
    expect(testData.models).toEqual(['mock-model-1', 'mock-model-2']);
    expect(testData.message).toContain('Connected');

    // 4. Save a custom provider profile
    const saveRes = await fetch(`${base}/api/providers/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Local Studio Test',
        baseURL: mockLLM.url.toString(),
        apiKey: 'local-test-key',
        model: 'mock-model-1',
        setActive: true,
      }),
    });
    const saveData = await saveRes.json() as any;
    expect(saveData.success).toBe(true);
    expect(saveData.config.model).toBe('mock-model-1');
    const custom = saveData.config.providers.find((p: any) => p.name === 'Local Studio Test');
    expect(custom).toBeDefined();
    expect(saveData.config.activeProviderId).toBe(custom.id);

    // 4b. Test with the key field blank: the saved key goes to the profile's
    // own server only, never to a URL typed into the form.
    seenAuth.length = 0;
    const sameServer = await fetch(`${base}/api/provider/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: custom.id, baseURL: mockLLM.url.toString(), model: 'mock-model-1' }),
    });
    expect(((await sameServer.json()) as any).models).toEqual(['mock-model-1', 'mock-model-2']);
    expect(seenAuth).toContain('Bearer local-test-key');
    const elsewhere = await fetch(`${base}/api/provider/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: custom.id, baseURL: stranger.url.toString(), model: 'mock-model-1' }),
    });
    expect(elsewhere.status).toBe(200);
    expect(strangerAuth.length).toBeGreaterThan(0);
    expect(strangerAuth.every(value => value === '')).toBe(true);

    // 5. Discover every model and persist a model selection for the active route
    const modelsRes = await fetch(`${base}/api/providers/models?providerId=${encodeURIComponent(custom.id)}`);
    const modelsData = await modelsRes.json() as any;
    expect(modelsRes.status).toBe(200);
    expect(modelsData.models).toEqual(['mock-model-1', 'mock-model-2']);
    expect(modelsData.modelDetails).toHaveLength(2);
    expect(modelsData.modelDetails[0].contextWindow).toBe(131072);
    const modelSwitchRes = await fetch(`${base}/api/providers/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: custom.id, model: 'mock-model-2' }),
    });
    const modelSwitchData = await modelSwitchRes.json() as any;
    expect(modelSwitchRes.status).toBe(200);
    expect(modelSwitchData.config.model).toBe('mock-model-2');
    expect(modelSwitchData.config.providers.find((p: any) => p.id === custom.id).model).toBe('mock-model-2');

    // 6. Delete custom provider profile
    const delRes = await fetch(`${base}/api/providers/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: custom.id }),
    });
    const delData = await delRes.json() as any;
    expect(delData.success).toBe(true);
    expect(delData.config.providers.some((p: any) => p.id === custom.id)).toBe(false);

    // 7. Refuse to delete built-in preset
    const badDel = await fetch(`${base}/api/providers/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'omniroute' }),
    });
    expect(badDel.status).toBe(400);

  } finally {
    child.kill();
    await child.exited;
    mockLLM.stop(true);
    stranger.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test('an untouched OmniRoute preset on the old port is moved to 20128 on disk, where the Rust core reads it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'alisa-providers-'));
  const home = mkdtempSync(join(tmpdir(), 'alisa-home-'));
  writeFileSync(join(root, '.alisa-config.json'), JSON.stringify({
    activeProviderId: 'omniroute',
    workspaceDir: root,
    recentWorkspaces: [root],
    providers: [{ id: 'omniroute', name: 'OmniRoute', baseURL: 'http://127.0.0.1:10009/v1', apiKey: '', model: 'auto/best-coding', isPreset: true }],
  }));
  const portProbe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = portProbe.port!;
  portProbe.stop(true);
  // A home without a Hermes config, so the preset's default is OmniRoute's own.
  const env: Record<string, string | undefined> = { ...process.env, PORT: String(port), ALISA_CONFIG_DIR: root, USERPROFILE: home, HOME: home, LOCALAPPDATA: home };
  delete env.OMNIROUTE_BASE_URL;
  const child = Bun.spawn([process.execPath, resolve('src/server/index.ts')], { env, stdout: 'ignore', stderr: 'ignore' });
  try {
    let config: any = null;
    for (let i = 0; i < 80 && !config; i++) {
      try { const response = await fetch(`http://127.0.0.1:${port}/api/config`); if (response.ok) config = await response.json(); } catch {}
      if (!config) await Bun.sleep(50);
    }
    expect(config.baseURL).toBe('http://localhost:20128/v1');
    const onDisk = JSON.parse(readFileSync(join(root, '.alisa-config.json'), 'utf8'));
    expect(onDisk.providers.find((p: any) => p.id === 'omniroute').baseURL).toBe('http://localhost:20128/v1');
    expect(onDisk.baseURL).toBe('http://localhost:20128/v1');
  } finally {
    child.kill();
    await child.exited;
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
