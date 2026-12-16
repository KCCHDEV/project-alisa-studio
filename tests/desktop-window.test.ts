import { test, expect } from 'bun:test';
import { terminalPathText } from '../src/web/desktop-window.ts';

test('dropped paths are typed the way a terminal pastes them', () => {
  expect(terminalPathText(['C:\\work\\a.ts'], true)).toBe('C:\\work\\a.ts');
  expect(terminalPathText(['C:\\My Files\\b.png', 'C:\\x\\(1).txt'], true)).toBe('"C:\\My Files\\b.png" "C:\\x\\(1).txt"');
  expect(terminalPathText(['/home/me/it\'s here.md'], false)).toBe(`'/home/me/it'\\''s here.md'`);
  expect(terminalPathText(['/tmp/plain.txt', '/tmp/$HOME'], false)).toBe(`/tmp/plain.txt '/tmp/$HOME'`);
  // A name with a line break would submit the line: never typed.
  expect(terminalPathText(['/tmp/a\nrm -rf x', '/tmp/ok'], false)).toBe('/tmp/ok');
  expect(terminalPathText([], true)).toBe('');
});
