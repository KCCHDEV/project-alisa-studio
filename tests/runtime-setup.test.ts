import { expect, test } from 'bun:test';
import { runtimeSetup } from '../src/web/components/IntegrationsPanel.tsx';
import type { RuntimeReport } from '../src/web/core-api.ts';

const engine = (name: string, installed: boolean, daemonRunning: boolean) => ({ name, installed, daemonRunning });
const report = (overrides: Partial<RuntimeReport> = {}): RuntimeReport => ({
  platform: 'windows',
  docker: engine('docker', false, false),
  podman: engine('podman', false, false),
  wsl: { supported: true, installed: false, distros: [] },
  ...overrides,
});

test('a missing runtime gets steps to set it up, a ready one none', () => {
  expect(runtimeSetup('local', report())).toBeNull();
  expect(runtimeSetup('docker', null)).toBeNull();

  const docker = runtimeSetup('docker', report())!;
  expect(docker.title).toBe('Docker is not installed');
  expect(docker.steps.some(step => step.copy === 'https://docs.docker.com/get-started/get-docker/')).toBe(true);
  expect(runtimeSetup('docker', report({ docker: engine('docker', true, false) }))!.title).toContain('not running');
  expect(runtimeSetup('docker', report({ platform: 'linux', docker: engine('docker', true, false) }))!.steps[0].copy).toBe('sudo systemctl start docker');
  expect(runtimeSetup('docker', report({ docker: engine('docker', true, true) }))).toBeNull();

  // Commands are separate steps: Windows PowerShell 5.1 has no `&&`.
  const podman = runtimeSetup('podman', report())!;
  expect(podman.steps.map(step => step.copy).filter(Boolean)).toEqual(['https://podman.io/docs/installation', 'podman machine init', 'podman machine start']);
  expect(runtimeSetup('podman', report({ platform: 'linux' }))!.steps.map(step => step.copy).filter(Boolean)).toEqual(['https://podman.io/docs/installation']);

  expect(runtimeSetup('wsl', report())!.steps[0].copy).toBe('wsl --install -d Ubuntu');
  expect(runtimeSetup('wsl', report({ wsl: { supported: true, installed: true, distros: [] } }))!.title).toBe('WSL has no Linux distribution yet');
  expect(runtimeSetup('wsl', report({ wsl: { supported: true, installed: true, distros: [{ name: 'Ubuntu', version: 2, isDefault: true, state: 'Stopped' } as any] } }))).toBeNull();
  expect(runtimeSetup('wsl', report({ platform: 'linux', wsl: { supported: false, installed: false, distros: [] } }))!.title).toContain('only available on Windows');
});
