import { test, expect } from 'bun:test';
import { absolutePath, formatBytes, groupMatches, slashPath, visibleTree, type TreeNode } from '../src/web/file-view.ts';

const tree: TreeNode[] = [
  { name: 'src', path: 'src', type: 'directory', children: [
    { name: 'app.ts', path: 'src\\app.ts', type: 'file' },
    { name: 'lib', path: 'src\\lib', type: 'directory', children: [{ name: 'util.ts', path: 'src\\lib\\util.ts', type: 'file' }] },
  ] },
  { name: 'docs', path: 'docs', type: 'directory', children: [{ name: 'lib', path: 'docs\\lib', type: 'directory', children: [{ name: 'guide.md', path: 'docs\\lib\\guide.md', type: 'file' }] }] },
  { name: 'README.md', path: 'README.md', type: 'file' },
];

test('paths are joined the way the checkout spells its root', () => {
  expect(absolutePath('C:\\work\\repo\\', 'src/lib/util.ts')).toBe('C:\\work\\repo\\src\\lib\\util.ts');
  expect(absolutePath('/home/me/repo', 'src\\app.ts')).toBe('/home/me/repo/src/app.ts');
  expect(absolutePath('/home/me/repo', '')).toBe('/home/me/repo');
  expect(slashPath('src\\lib\\util.ts')).toBe('src/lib/util.ts');
});

test('a filter keeps matches and opens their folders by path, not by name', () => {
  expect(visibleTree(tree, {})).toBeNull();
  const util = visibleTree(tree, { filter: 'UTIL' })!;
  expect([...util.keep].sort()).toEqual(['src', 'src/lib', 'src/lib/util.ts']);
  expect([...util.open].sort()).toEqual(['src', 'src/lib']);
  // "lib" matches two folders; each keeps its own path.
  const lib = visibleTree(tree, { filter: 'lib' })!;
  expect(lib.keep.has('docs/lib')).toBe(true);
  expect(lib.keep.has('src/lib')).toBe(true);
});

test('changed-only keeps changed files and their folders', () => {
  const changed = visibleTree(tree, { changedOnly: true, statuses: { 'src/lib/util.ts': ' M', 'README.md': '??', 'gone.ts': ' D' } })!;
  expect([...changed.keep].sort()).toEqual(['README.md', 'src', 'src/lib', 'src/lib/util.ts']);
  const both = visibleTree(tree, { changedOnly: true, filter: 'readme', statuses: { 'src/lib/util.ts': ' M', 'README.md': '??' } })!;
  expect([...both.keep]).toEqual(['README.md']);
  expect(visibleTree(tree, { changedOnly: true, statuses: {} })!.keep.size).toBe(0);
});

test('search matches are grouped per file in the order found', () => {
  const groups = groupMatches([
    { path: 'b.ts', line: 3, column: 1, text: 'x' },
    { path: 'a.ts', line: 1, column: 1, text: 'y' },
    { path: 'b.ts', line: 9, column: 2, text: 'z' },
  ]);
  expect(groups.map(group => [group.path, group.matches.map(match => match.line)])).toEqual([['b.ts', [3, 9]], ['a.ts', [1]]]);
  expect(formatBytes(512)).toBe('512 B');
  expect(formatBytes(2048)).toBe('2.0 KB');
  expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
});
