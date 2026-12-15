import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyIntoWorktree, validCopyPattern } from '../src/server/worktree-setup.ts';
import { IntegrationsReader, HANDOFF_FILE, projectKey } from '../src/server/integrations.ts';
import { WorktreeRegistry } from '../src/server/worktrees.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function sandbox(): string {
  return mkdtempSync(join(tmpdir(), 'alisa-setup-'));
}

test('copy patterns follow the same rules as the Rust core', () => {
  // Mirrors `copy_patterns_stay_inside_the_project` in worktree_setup.rs.
  for (const good of ['.env', '.env.*', 'config/*.local.json', 'apps/web/.env.local', 'secrets/dev?.key']) {
    expect(validCopyPattern(good)).toBe(true);
  }
  for (const bad of ['', '../.env', '/etc/passwd', 'C:/x', 'a\\b', '*/x.json', 'a/**/b', '.git/config', 'a/./b', 'a//b', '~/.ssh/id', 'x[1]', 'a\nb']) {
    expect(validCopyPattern(bad)).toBe(false);
  }
});

test('copies matching files once, keeps what is there, and refuses links', () => {
  const root = sandbox();
  try {
    const project = join(root, 'project');
    const worktree = join(root, 'worktree');
    mkdirSync(join(project, 'config'), { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(project, '.env'), 'SECRET=1\n');
    writeFileSync(join(project, '.env.local'), 'LOCAL=1\n');
    writeFileSync(join(project, 'config', 'a.local.json'), '{"a":1}');
    writeFileSync(join(project, 'config', 'b.json'), '{}');
    writeFileSync(join(project, 'README.md'), '# project\n');
    writeFileSync(join(worktree, 'README.md'), '# from git\n');
    let linked = false;
    try {
      symlinkSync(join(project, '.env'), join(project, '.env.link'));
      linked = true;
    } catch {
      // Creating links needs extra rights on some Windows setups.
    }

    const report = copyIntoWorktree(project, worktree, ['.env*', 'config/*.local.json', 'README.md', 'missing.txt', '../escape']);
    expect(report.copied).toEqual(['.env', '.env.local', 'config/a.local.json']);
    expect(report.kept).toEqual(['README.md']);
    expect(readFileSync(join(worktree, 'README.md'), 'utf8')).toBe('# from git\n');
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(existsSync(join(worktree, 'config', 'b.json'))).toBe(false);
    expect(report.skipped.map(item => item.path)).toContain('../escape');
    if (linked) expect(report.skipped).toContainEqual({ path: '.env.link', reason: 'a link' });

    // A second run copies nothing and never overwrites.
    writeFileSync(join(worktree, '.env'), 'EDITED\n');
    const again = copyIntoWorktree(project, worktree, ['.env*']);
    expect(again.copied).toEqual([]);
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('EDITED\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a folder in the worktree that links elsewhere is never written through', () => {
  const root = sandbox();
  try {
    const project = join(root, 'project');
    const worktree = join(root, 'worktree');
    const outside = join(root, 'outside');
    mkdirSync(join(project, 'config'), { recursive: true });
    mkdirSync(worktree, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(project, 'config', 'app.local.json'), '{}');
    try {
      symlinkSync(outside, join(worktree, 'config'), 'junction');
    } catch {
      return; // No link support here; nothing to check.
    }
    const report = copyIntoWorktree(project, worktree, ['config/*.local.json']);
    expect(report.copied).toEqual([]);
    expect(report.skipped[0]?.reason).toContain('outside the worktree');
    expect(existsSync(join(outside, 'app.local.json'))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('new worktrees get the files the hand-off lists', async () => {
  const root = sandbox();
  const repo = join(root, 'repo');
  const runtime = join(root, 'runtime');
  mkdirSync(repo, { recursive: true });
  mkdirSync(runtime, { recursive: true });
  try {
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Alisa Test');
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    writeFileSync(join(repo, 'index.js'), 'console.log(1);\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'init');
    writeFileSync(join(repo, '.env'), 'API_URL=http://localhost\n');

    // What the Rust core publishes, including a pattern it would never let through.
    writeFileSync(join(runtime, HANDOFF_FILE), JSON.stringify({
      version: 1,
      pid: process.pid,
      updatedAt: Date.now(),
      projects: { [projectKey(repo)]: { path: repo, runtime: { kind: 'local', agentCommands: false }, copyFiles: ['.env', '../../etc/passwd'] } },
    }));
    const reader = new IntegrationsReader(runtime);
    expect(reader.copyFiles(repo)).toEqual(['.env']);
    expect(reader.copyFiles(join(root, 'elsewhere'))).toEqual([]);

    const registry = new WorktreeRegistry({ runtimeDir: runtime, copyFilesFor: workspace => reader.copyFiles(workspace) });
    const record = await registry.create({ workspace: repo, title: 'Uses env' });
    expect(record.setup?.copied).toEqual(['.env']);
    expect(readFileSync(join(record.path, '.env'), 'utf8')).toBe('API_URL=http://localhost\n');
    // Ignored by git, so the worktree still counts as clean.
    expect(record.status.dirtyCount).toBe(0);

    const plain = new WorktreeRegistry({ runtimeDir: join(root, 'runtime2') });
    const other = await plain.create({ workspace: repo, title: 'No setup' });
    expect(other.setup).toBeUndefined();
    expect(existsSync(join(other.path, '.env'))).toBe(false);
  } finally {
    try {
      for (const line of git(repo, 'worktree', 'list', '--porcelain').split('\n')) {
        const target = line.startsWith('worktree ') ? line.slice(9).trim() : '';
        if (target && target !== repo) execFileSync('git', ['worktree', 'remove', '--force', target], { cwd: repo, windowsHide: true, stdio: 'ignore' });
      }
    } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 30_000);
