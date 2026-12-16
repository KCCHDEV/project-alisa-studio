import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveWorkspacePath } from '../core/workspace';

/**
 * Files of one checkout (the project folder or one of its worktrees) for the
 * workspace's explorer: view, quick edits and content search. Every path is
 * resolved inside the checkout (`resolveWorkspacePath` follows links, so one
 * pointing outside is refused), and an edit is refused when the file changed
 * on disk since it was opened, because agents write to the same files.
 */

/** Text larger than this is not shown (an editor is the right tool). */
export const MAX_VIEW_BYTES = 2 * 1024 * 1024;
/** Images larger than this are not sent. */
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
/** Content search stops after this many matching lines. */
export const SEARCH_LIMIT = 300;

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

export type CheckoutFile =
  | { kind: 'text'; path: string; size: number; content: string; hash: string; eol: 'crlf' | 'lf' }
  | { kind: 'image'; path: string; size: number; mime: string }
  | { kind: 'binary' | 'too-large'; path: string; size: number };

export class FileConflictError extends Error {
  constructor() {
    super('The file changed on disk since you opened it (an agent may have edited it). Reload it, or save again to overwrite.');
    this.name = 'FileConflictError';
  }
}

export function fileHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 20);
}

/** The relative path in the form the UI shows and sends back. */
function displayPath(root: string, full: string): string {
  return path.relative(fs.realpathSync(root), full).split(path.sep).join('/');
}

function resolveFile(root: string, requested: string): string {
  const rel = requested.trim().replaceAll('\\', '/');
  if (!rel) throw new Error('A file path is required');
  const full = resolveWorkspacePath(root, rel);
  if (!fs.existsSync(full)) throw new Error('File not found');
  if (!fs.statSync(full).isFile()) throw new Error('Not a file');
  return full;
}

export function imageType(file: string): string | undefined {
  return IMAGE_TYPES[path.extname(file).toLowerCase()];
}

export function readCheckoutFile(root: string, requested: string): CheckoutFile {
  const full = resolveFile(root, requested);
  const rel = displayPath(root, full);
  const size = fs.statSync(full).size;
  const mime = imageType(full);
  if (mime) return size > MAX_IMAGE_BYTES ? { kind: 'too-large', path: rel, size } : { kind: 'image', path: rel, size, mime };
  if (size > MAX_VIEW_BYTES) return { kind: 'too-large', path: rel, size };
  const bytes = fs.readFileSync(full);
  if (bytes.subarray(0, 8000).includes(0)) return { kind: 'binary', path: rel, size };
  const text = bytes.toString('utf8');
  const eol = text.includes('\r\n') ? 'crlf' : 'lf';
  return { kind: 'text', path: rel, size, content: eol === 'crlf' ? text.replace(/\r\n/g, '\n') : text, hash: fileHash(bytes), eol };
}

/** The bytes of an image in the checkout, for the viewer. */
export function readCheckoutImage(root: string, requested: string): { bytes: Buffer; mime: string } {
  const full = resolveFile(root, requested);
  const mime = imageType(full);
  if (!mime) throw new Error('Not an image');
  if (fs.statSync(full).size > MAX_IMAGE_BYTES) throw new Error('Image is too large to show');
  return { bytes: fs.readFileSync(full), mime };
}

/**
 * Save a quick edit to a file that exists. `baseHash` is the hash the file had
 * when it was opened: a different one on disk means someone else wrote it, and
 * the save is refused unless `baseHash` is left out (overwrite). Line endings
 * follow the file: one with CRLF keeps CRLF.
 */
export function writeCheckoutFile(root: string, requested: string, content: string, baseHash?: string): { path: string; hash: string } {
  const full = resolveFile(root, requested);
  if (Buffer.byteLength(content, 'utf8') > MAX_VIEW_BYTES) throw new Error('The file is too large to save from here');
  const current = fs.readFileSync(full);
  if (current.subarray(0, 8000).includes(0)) throw new Error('Binary files cannot be edited here');
  if (baseHash && fileHash(current) !== baseHash) throw new FileConflictError();
  const crlf = current.toString('utf8').includes('\r\n');
  const text = crlf ? content.replace(/\r?\n/g, '\r\n') : content;
  const bytes = Buffer.from(text, 'utf8');
  fs.writeFileSync(full, bytes);
  return { path: displayPath(root, full), hash: fileHash(bytes) };
}

export interface SearchMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

/** `git grep --null --column -n` output: `path\0line\0column\0text`, one match per line. */
export function parseGrepOutput(output: string, limit = SEARCH_LIMIT): { matches: SearchMatch[]; truncated: boolean } {
  const matches: SearchMatch[] = [];
  const lines = output.split('\n');
  for (const raw of lines) {
    if (!raw) continue;
    const parts = raw.split('\0');
    if (parts.length < 4) continue;
    const [file, line, column, ...rest] = parts;
    const lineNumber = Number(line);
    if (!file || !Number.isInteger(lineNumber) || lineNumber < 1) continue;
    if (path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) continue;
    if (matches.length >= limit) return { matches, truncated: true };
    const text = rest.join('\0').replace(/\r$/, '');
    matches.push({ path: file.split('\\').join('/'), line: lineNumber, column: Math.max(1, Number(column) || 1), text: text.length > 240 ? `${text.slice(0, 240)}…` : text });
  }
  return { matches, truncated: false };
}

function isGitCheckout(root: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, windowsHide: true, timeout: 5000 }, (error, stdout) => resolve(!error && stdout.trim() === 'true'));
  });
}

/**
 * Lines that contain `query` (a fixed string; any case when it is all lower
 * case). In a repository this is tracked and untracked files minus ignored
 * ones; elsewhere every file but node_modules and .git.
 */
export async function searchCheckout(root: string, query: string): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
  const needle = query.trim();
  if (!needle) return { matches: [], truncated: false };
  if (needle.length > 200) throw new Error('Search text is too long');
  const repo = await isGitCheckout(root);
  const args = [
    '-c', 'core.quotepath=off',
    'grep', '-n', '--column', '--null', '-I', '-F',
    ...(needle === needle.toLowerCase() ? ['-i'] : []),
    ...(repo ? ['--untracked'] : ['--no-index', '--exclude-standard']),
    '-e', needle,
    '--', '.', ':(exclude)node_modules', ':(exclude).git',
  ];
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: root, windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      const out = String(stdout ?? '');
      if (!error) return resolve(parseGrepOutput(out));
      const failure = error as { code?: number | string; killed?: boolean };
      // 1: nothing matched. Output past the buffer: what fitted, cut short.
      if (failure.code === 1 && !out) return resolve({ matches: [], truncated: false });
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || failure.killed) {
        const parsed = parseGrepOutput(out.slice(0, out.lastIndexOf('\n') + 1));
        return resolve({ matches: parsed.matches, truncated: true });
      }
      reject(new Error('Content search failed (is Git installed?)'));
    });
  });
}
