import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  baseBranch,
  checkFromRollup,
  CommandError,
  createPullRequest,
  draftPullRequest,
  failingChecksPrompt,
  parsePullRequest,
  pullRequestStatus,
  runCommand,
  safeExternalUrl,
  type Runner,
} from '../src/server/pull-requests.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

/** Real git; `gh` answered by `onGh`, which records what it was asked. Nothing reaches GitHub. */
function fakeGh(onGh: (args: string[]) => { stdout?: string; error?: CommandError }): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (command, args, cwd) => {
    if (command !== 'gh') return runCommand(command, args, cwd);
    calls.push(args);
    const answer = onGh(args);
    if (answer.error) throw answer.error;
    return { stdout: answer.stdout ?? '', stderr: '' };
  };
  return { run, calls };
}

const ROLLUP = JSON.stringify({
  number: 12,
  title: 'Fix login',
  url: 'https://github.com/acme/app/pull/12',
  state: 'OPEN',
  isDraft: false,
  reviewDecision: 'REVIEW_REQUIRED',
  mergeable: 'MERGEABLE',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/2' },
    { __typename: 'CheckRun', name: 'build', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/3' },
    { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: '' },
    { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' },
    { __typename: 'StatusContext', context: 'vercel', state: 'PENDING', targetUrl: 'https://vercel.com/x' },
    { __typename: 'StatusContext', context: 'codecov', state: 'ERROR' },
  ],
});

test('checks from the rollup are summed up, and a failing one becomes a prompt for the agent', () => {
  const pr = parsePullRequest(ROLLUP);
  expect(pr).toMatchObject({ number: 12, state: 'OPEN', reviewDecision: 'REVIEW_REQUIRED', summary: { total: 6, passed: 1, failed: 2, pending: 2 } });
  expect(pr.checks.map(check => `${check.name}:${check.state}`)).toEqual(['CI / test:failed', 'CI / build:passed', 'lint:pending', 'docs:skipped', 'vercel:pending', 'codecov:failed']);
  expect(checkFromRollup(null)).toBeNull();
  const prompt = failingChecksPrompt(pr);
  expect(prompt).toContain('CI checks failed on pull request #12');
  expect(prompt).toContain('- CI / test (https://github.com/acme/app/actions/runs/1/job/2)');
  expect(prompt).toContain('- codecov');
  expect(prompt).not.toContain('build');
});

test('status: no gh, no PR yet, not logged in, or the PR', async () => {
  const missing = fakeGh(() => ({ error: new CommandError('gh is not installed', '', true) }));
  expect(await pullRequestStatus('.', 'alisa/x', missing.run)).toEqual({ available: false, reason: expect.stringContaining('Install the GitHub CLI') });
  const none = fakeGh(() => ({ error: new CommandError('no pull requests found for branch "alisa/x"', '') }));
  expect(await pullRequestStatus('.', 'alisa/x', none.run)).toEqual({ available: true, pr: null });
  const auth = fakeGh(() => ({ error: new CommandError('To get started with GitHub CLI, please run:  gh auth login', '') }));
  expect(await pullRequestStatus('.', 'alisa/x', auth.run)).toEqual({ available: false, reason: 'Run gh auth login to link pull requests.' });
  const found = fakeGh(() => ({ stdout: ROLLUP }));
  const status = await pullRequestStatus('.', 'alisa/x', found.run);
  expect(status.available && status.pr?.number).toBe(12);
  expect(found.calls[0].slice(0, 3)).toEqual(['pr', 'view', 'alisa/x']);
});

test('base branches and links', () => {
  expect(baseBranch('main')).toBe('main');
  expect(baseBranch('origin/develop')).toBe('develop');
  expect(baseBranch('refs/heads/release')).toBe('release');
  expect(baseBranch('HEAD')).toBeUndefined();
  expect(baseBranch('3f2a9c1')).toBeUndefined();
  expect(baseBranch(null)).toBeUndefined();
  expect(safeExternalUrl('https://github.com/acme/app/pull/12')).toBe('https://github.com/acme/app/pull/12');
  for (const bad of ['http://x.test', 'file:///C:/Windows', 'javascript:alert(1)', 'https://user:pw@x.test', 'https://x.test/a b', 'https://x.test/"&calc', 42, '']) {
    expect(safeExternalUrl(bad)).toBeNull();
  }
});

test('create: pushes the branch to origin and opens the PR, after refusing what would not be in it', async () => {
  const base = mkdtempSync(join(tmpdir(), 'alisa-pr-'));
  try {
    const origin = join(base, 'origin.git');
    const repo = join(base, 'repo');
    git(base, 'init', '-q', '--bare', origin);
    git(base, 'init', '-q', '-b', 'main', repo);
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'app.txt'), 'v1\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    git(repo, 'checkout', '-qb', 'alisa/fix-login');

    const gh = fakeGh(args => (args[0] === 'pr' && args[1] === 'create' ? { stdout: 'Creating pull request…\nhttps://github.com/acme/app/pull/13\n' } : { stdout: '' }));
    const request = { cwd: repo, branch: 'alisa/fix-login', baseRef: 'main', title: 'Fix login', body: '- Fix login' };

    await expect(createPullRequest(request, gh.run)).rejects.toThrow('no commits');
    writeFileSync(join(repo, 'app.txt'), 'v2\n');
    await expect(createPullRequest(request, gh.run)).rejects.toThrow('uncommitted');
    git(repo, 'commit', '-qam', 'Fix the login form');
    await expect(createPullRequest(request, gh.run)).rejects.toThrow('no origin remote');
    git(repo, 'remote', 'add', 'origin', origin);

    const draft = await draftPullRequest(repo, 'Fix login', 'main', gh.run);
    expect(draft.commits).toBe(1);
    expect(draft.body).toContain('- Fix the login form');

    expect(await createPullRequest({ ...request, draft: true }, gh.run)).toEqual({ url: 'https://github.com/acme/app/pull/13' });
    expect(git(origin, 'branch', '--list', 'alisa/fix-login').trim()).toContain('alisa/fix-login');
    expect(gh.calls).toEqual([['pr', 'create', '--head', 'alisa/fix-login', '--title', 'Fix login', '--body', '- Fix login', '--base', 'main', '--draft']]);
    await expect(createPullRequest({ ...request, title: '  ' }, gh.run)).rejects.toThrow('title');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 60_000);
