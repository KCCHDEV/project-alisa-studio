import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileConflictError,
  MAX_VIEW_BYTES,
  parseGrepOutput,
  readCheckoutFile,
  readCheckoutImage,
  searchCheckout,
  writeCheckoutFile,
} from '../src/server/checkout-files.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function withFolder(run: (root: string, outside: string) => void | Promise<void>) {
  const base = mkdtempSync(join(tmpdir(), 'alisa-checkout-'));
  const root = join(base, 'checkout');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  return Promise.resolve(run(root, outside)).finally(() => rmSync(base, { recursive: true, force: true }));
}

test('reads text, keeps CRLF files CRLF, and tells images and binaries apart', () => withFolder(root => {
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'win.txt'), 'one\r\ntwo\r\n');
  writeFileSync(join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  writeFileSync(join(root, 'data.bin'), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(root, 'big.log'), Buffer.alloc(MAX_VIEW_BYTES + 1, 97));

  const text = readCheckoutFile(root, 'src\\a.ts');
  expect(text).toMatchObject({ kind: 'text', path: 'src/a.ts', content: 'export const a = 1;\n', eol: 'lf' });

  const crlf = readCheckoutFile(root, 'win.txt');
  expect(crlf).toMatchObject({ kind: 'text', content: 'one\ntwo\n', eol: 'crlf' });
  if (crlf.kind !== 'text') throw new Error('expected text');
  const saved = writeCheckoutFile(root, 'win.txt', 'one\ntwo\nthree\n', crlf.hash);
  expect(readFileSync(join(root, 'win.txt'), 'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
  expect(saved.hash).not.toBe(crlf.hash);

  expect(readCheckoutFile(root, 'logo.png')).toMatchObject({ kind: 'image', mime: 'image/png' });
  expect(readCheckoutImage(root, 'logo.png').bytes.length).toBe(7);
  expect(() => readCheckoutImage(root, 'src/a.ts')).toThrow('Not an image');
  expect(readCheckoutFile(root, 'data.bin')).toMatchObject({ kind: 'binary', size: 4 });
  expect(readCheckoutFile(root, 'big.log')).toMatchObject({ kind: 'too-large' });
  expect(() => writeCheckoutFile(root, 'data.bin', 'x')).toThrow('Binary');
}));

test('a save is refused when an agent changed the file meanwhile, unless it overwrites', () => withFolder(root => {
  const file = join(root, 'src', 'a.ts');
  writeFileSync(file, 'v1\n');
  const opened = readCheckoutFile(root, 'src/a.ts');
  if (opened.kind !== 'text') throw new Error('expected text');
  writeFileSync(file, 'v2 from the agent\n');
  expect(() => writeCheckoutFile(root, 'src/a.ts', 'my edit\n', opened.hash)).toThrow(FileConflictError);
  expect(readFileSync(file, 'utf8')).toBe('v2 from the agent\n');
  writeCheckoutFile(root, 'src/a.ts', 'my edit\n');
  expect(readFileSync(file, 'utf8')).toBe('my edit\n');
}));

test('paths stay inside the checkout; only files that exist are read or written', () => withFolder((root, outside) => {
  writeFileSync(join(outside, 'secret.txt'), 'nope');
  expect(() => readCheckoutFile(root, '../outside/secret.txt')).toThrow('outside');
  expect(() => readCheckoutFile(root, join(outside, 'secret.txt'))).toThrow('outside');
  expect(() => writeCheckoutFile(root, '../outside/secret.txt', 'x')).toThrow('outside');
  expect(() => readCheckoutFile(root, 'src')).toThrow('Not a file');
  expect(() => readCheckoutFile(root, 'missing.txt')).toThrow('File not found');
  expect(() => writeCheckoutFile(root, 'new.txt', 'x')).toThrow('File not found');
  expect(() => readCheckoutFile(root, '  ')).toThrow('required');
  let linked = false;
  try {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    linked = true;
  } catch { /* Symlinks need extra rights on Windows. */ }
  if (linked) {
    expect(() => readCheckoutFile(root, 'link.txt')).toThrow('outside');
    expect(() => writeCheckoutFile(root, 'link.txt', 'x')).toThrow('outside');
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('nope');
  }
}));

test('grep output is parsed into matches, capped, and never names a path outside', () => {
  const out = 'a.txt\x001\x001\x00hello World\nsub dir/b c.txt\x002\x004\x00say hello\r\n../x\x001\x001\x00bad\nbroken line\n';
  expect(parseGrepOutput(out)).toEqual({
    matches: [
      { path: 'a.txt', line: 1, column: 1, text: 'hello World' },
      { path: 'sub dir/b c.txt', line: 2, column: 4, text: 'say hello' },
    ],
    truncated: false,
  });
  expect(parseGrepOutput(out, 1)).toEqual({ matches: [{ path: 'a.txt', line: 1, column: 1, text: 'hello World' }], truncated: true });
});

test('content search covers tracked and new files, skips ignored ones, and works outside a repository', () => withFolder(async root => {
  git(root, 'init', '-q');
  writeFileSync(join(root, '.gitignore'), '*.log\nnode_modules/\n');
  writeFileSync(join(root, 'src', 'a.ts'), 'const Hello = 1;\nhello();\n');
  writeFileSync(join(root, 'new file.md'), 'say hello\n');
  writeFileSync(join(root, 'debug.log'), 'hello from a log\n');
  mkdirSync(join(root, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'x', 'i.js'), 'hello\n');
  git(root, 'add', 'src/a.ts', '.gitignore');

  const any = await searchCheckout(root, 'hello');
  expect(any.matches.map(match => `${match.path}:${match.line}`).sort()).toEqual(['new file.md:1', 'src/a.ts:1', 'src/a.ts:2']);
  // Upper case in the query: exact case.
  const exact = await searchCheckout(root, 'Hello');
  expect(exact.matches.map(match => `${match.path}:${match.line}`)).toEqual(['src/a.ts:1']);
  expect(await searchCheckout(root, 'nothing-like-this')).toEqual({ matches: [], truncated: false });
  expect(await searchCheckout(root, '   ')).toEqual({ matches: [], truncated: false });
  // A query is text, never an option or a pattern.
  expect((await searchCheckout(root, '--version')).matches).toEqual([]);
  expect((await searchCheckout(root, '.*')).matches).toEqual([]);

  rmSync(join(root, '.git'), { recursive: true, force: true });
  const plain = await searchCheckout(root, 'say hello');
  expect(plain.matches.map(match => match.path)).toEqual(['new file.md']);
}), 30_000);
