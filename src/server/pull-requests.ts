import { execFile } from 'node:child_process';

/**
 * Pull requests for a worktree's branch through the GitHub CLI (`gh`), the
 * way the Claude app and Orca link a PR and its checks to each checkout:
 * status and checks, a draft from the branch's commits, and push + create.
 * Everything runs as argv (no shell), in the worktree's folder, with the
 * user's own `gh` login; nothing is pushed or created unless the user asks.
 */

export type Runner = (command: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;

export class CommandError extends Error {
  constructor(message: string, readonly stderr: string, readonly missing = false) {
    super(message);
    this.name = 'CommandError';
  }
}

export const runCommand: Runner = (command, args, cwd) => new Promise((resolve, reject) => {
  execFile(command, args, { cwd, windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' } }, (error, stdout, stderr) => {
    if (!error) return resolve({ stdout: String(stdout), stderr: String(stderr) });
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    const detail = String(stderr || '').trim() || error.message;
    reject(new CommandError(missing ? `${command} is not installed` : detail, String(stderr ?? ''), missing));
  });
});

export type CheckState = 'passed' | 'failed' | 'pending' | 'skipped';

export interface PullRequestCheck {
  name: string;
  state: CheckState;
  url?: string;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED' | string;
  isDraft: boolean;
  reviewDecision: string | null;
  mergeable: string | null;
  checks: PullRequestCheck[];
  summary: { total: number; passed: number; failed: number; pending: number };
}

export type PullRequestStatus =
  | { available: false; reason: string }
  | { available: true; pr: PullRequestInfo | null };

const GH_MISSING = 'Install the GitHub CLI (gh) and run gh auth login to link pull requests.';

/** One entry of `statusCheckRollup`: a check run (Actions…) or a commit status. */
export function checkFromRollup(item: any): PullRequestCheck | null {
  if (!item || typeof item !== 'object') return null;
  if (item.__typename === 'StatusContext' || 'context' in item) {
    const state = String(item.state ?? '').toUpperCase();
    return {
      name: String(item.context ?? 'status'),
      state: state === 'SUCCESS' ? 'passed' : state === 'FAILURE' || state === 'ERROR' ? 'failed' : 'pending',
      url: typeof item.targetUrl === 'string' && item.targetUrl ? item.targetUrl : undefined,
    };
  }
  const status = String(item.status ?? '').toUpperCase();
  const conclusion = String(item.conclusion ?? '').toUpperCase();
  let state: CheckState = 'pending';
  if (status === 'COMPLETED' || conclusion) {
    if (conclusion === 'SUCCESS') state = 'passed';
    else if (conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') state = 'skipped';
    else if (conclusion === '' && status === 'COMPLETED') state = 'passed';
    else state = 'failed';
  }
  const name = [item.workflowName, item.name].filter(part => typeof part === 'string' && part).join(' / ') || 'check';
  return { name, state, url: typeof item.detailsUrl === 'string' && item.detailsUrl ? item.detailsUrl : undefined };
}

export function parsePullRequest(json: string): PullRequestInfo {
  const raw = JSON.parse(json);
  const checks = (Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : []).map(checkFromRollup).filter(Boolean) as PullRequestCheck[];
  return {
    number: Number(raw.number),
    title: String(raw.title ?? ''),
    url: String(raw.url ?? ''),
    state: String(raw.state ?? 'OPEN'),
    isDraft: raw.isDraft === true,
    reviewDecision: raw.reviewDecision ? String(raw.reviewDecision) : null,
    mergeable: raw.mergeable ? String(raw.mergeable) : null,
    checks,
    summary: {
      total: checks.length,
      passed: checks.filter(check => check.state === 'passed').length,
      failed: checks.filter(check => check.state === 'failed').length,
      pending: checks.filter(check => check.state === 'pending').length,
    },
  };
}

const VIEW_FIELDS = 'number,title,url,state,isDraft,reviewDecision,mergeable,statusCheckRollup';

/** The PR whose head is `branch`, if there is one. */
export async function pullRequestStatus(cwd: string, branch: string, run: Runner = runCommand): Promise<PullRequestStatus> {
  try {
    const { stdout } = await run('gh', ['pr', 'view', branch, '--json', VIEW_FIELDS], cwd);
    return { available: true, pr: parsePullRequest(stdout) };
  } catch (error) {
    const failure = error instanceof CommandError ? error : new CommandError(String(error), '');
    if (failure.missing) return { available: false, reason: GH_MISSING };
    const text = `${failure.message}\n${failure.stderr}`.toLowerCase();
    if (text.includes('no pull requests found') || text.includes('no open pull requests')) return { available: true, pr: null };
    if (text.includes('gh auth login') || text.includes('not logged')) return { available: false, reason: 'Run gh auth login to link pull requests.' };
    if (text.includes('none of the git remotes') || text.includes('no git remotes') || text.includes('not a git repository')) return { available: false, reason: 'This repository has no GitHub remote.' };
    return { available: false, reason: failure.message.split('\n')[0].slice(0, 200) };
  }
}

/** A base branch `gh` understands: `main` from `main` or `origin/main`; nothing for HEAD or a commit. */
export function baseBranch(baseRef: string | null | undefined): string | undefined {
  const ref = (baseRef ?? '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
  if (!ref || ref === 'HEAD' || /^[0-9a-f]{7,40}$/i.test(ref)) return undefined;
  return ref;
}

/** Title and body proposed for a new PR: the task's title and the branch's commits. */
export async function draftPullRequest(cwd: string, title: string, baseRef: string, run: Runner = runCommand): Promise<{ title: string; body: string; commits: number }> {
  let subjects: string[] = [];
  let stat = '';
  try {
    subjects = (await run('git', ['log', '--no-merges', '--format=%s', `${baseRef}..HEAD`], cwd)).stdout.split('\n').map(line => line.trim()).filter(Boolean);
    stat = (await run('git', ['diff', '--shortstat', `${baseRef}...HEAD`], cwd)).stdout.trim();
  } catch { /* A draft without the list is still a draft. */ }
  const body = [
    subjects.length ? '## Changes' : '',
    ...subjects.reverse().map(subject => `- ${subject}`),
    stat ? `\n${stat}` : '',
  ].filter(Boolean).join('\n');
  return { title: title.trim() || subjects[0] || 'Update', body, commits: subjects.length };
}

/**
 * Push the branch to `origin` and open a PR for it. Refused while there are
 * uncommitted changes (they would not be in the PR) or nothing to propose.
 */
export async function createPullRequest(
  options: { cwd: string; branch: string; baseRef: string; title: string; body: string; draft?: boolean },
  run: Runner = runCommand,
): Promise<{ url: string }> {
  const { cwd, branch } = options;
  const title = options.title.trim();
  if (!title) throw new Error('A pull request needs a title');
  if (/^-/.test(branch) || !branch.trim()) throw new Error('Invalid branch');
  const dirty = (await run('git', ['status', '--porcelain'], cwd)).stdout.trim();
  if (dirty) throw new Error('Commit or discard the uncommitted changes first: they would not be in the pull request.');
  const ahead = Number((await run('git', ['rev-list', '--count', `${options.baseRef}..HEAD`], cwd).catch(() => ({ stdout: '1', stderr: '' }))).stdout.trim() || '0');
  if (!ahead) throw new Error('This branch has no commits that are not in the base yet.');
  try {
    await run('git', ['remote', 'get-url', 'origin'], cwd);
  } catch {
    throw new Error('This repository has no origin remote to push the branch to.');
  }
  await run('git', ['push', '--set-upstream', 'origin', `${branch}:${branch}`], cwd);
  const base = baseBranch(options.baseRef);
  const args = ['pr', 'create', '--head', branch, '--title', title, '--body', options.body ?? ''];
  if (base) args.push('--base', base);
  if (options.draft) args.push('--draft');
  try {
    const { stdout } = await run('gh', args, cwd);
    const url = stdout.split('\n').map(line => line.trim()).reverse().find(line => /^https?:\/\//.test(line));
    return { url: url ?? stdout.trim() };
  } catch (error) {
    if (error instanceof CommandError && error.missing) throw new Error(`The branch was pushed. ${GH_MISSING}`);
    throw error;
  }
}

/** What to tell the worktree's agent when checks fail: read the failures, fix, push. */
export function failingChecksPrompt(pr: Pick<PullRequestInfo, 'number' | 'url' | 'checks'>): string {
  const failed = pr.checks.filter(check => check.state === 'failed');
  return [
    `CI checks failed on pull request #${pr.number} (${pr.url}):`,
    ...failed.map(check => `- ${check.name}${check.url ? ` (${check.url})` : ''}`),
    `Read the failures (gh pr checks ${pr.number}, then gh run view <run id> --log-failed), fix the cause, run the checks locally, commit and git push.`,
  ].join('\n');
}

/** An https URL that is safe to hand to the system's browser. */
export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (/["'<>\s^`|]/.test(value)) return null;
    return url.toString();
  } catch {
    return null;
  }
}
