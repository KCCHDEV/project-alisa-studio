import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMatrix, collect } from '../scripts/ci-build';

test('Build menu matches the supported runner matrix', async () => {
  const workflow = Bun.YAML.parse(await Bun.file('.github/workflows/ci-build.yml').text()) as any;
  const options = workflow.on.workflow_dispatch.inputs.platform.options;
  expect(options).toEqual(['all', ...buildMatrix().include.map(target => target.platform)]);
  for (const name of options.slice(1)) expect(buildMatrix(name).include.map(p => p.platform)).toEqual([name]);
  expect(() => buildMatrix('unknown')).toThrow();
  expect(workflow.jobs.release.if).toContain("github.event_name == 'push'");
});

test('Artifacts require complete installers and release signatures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alisa-ci-'));
  try {
    const root = join(dir, 'bundle');
    const out = join(dir, 'output');
    mkdirSync(root);
    writeFileSync(join(root, 'test-setup.exe'), 'test');
    expect(() => collect('windows-x64', false, root, out)).toThrow();
    writeFileSync(join(root, 'test.msi'), 'test');
    writeFileSync(join(root, 'unrelated.key'), 'excluded');
    collect('windows-x64', false, root, out);
    expect(readdirSync(out).length).toBe(3);
    expect(() => collect('windows-x64', true, root, out)).toThrow();
    writeFileSync(join(root, 'test-setup.exe.sig'), 'test');
    collect('windows-x64', true, root, out);
    expect(readdirSync(out).length).toBe(4);
    expect(readdirSync(out).some(name => name.endsWith('.key'))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
