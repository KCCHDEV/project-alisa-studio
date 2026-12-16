import { test, expect } from 'bun:test';
import { MAX_PANES, paneGridClass, resizePanes } from '../src/web/terminal-layout.ts';

test('each pane count has its own grid', () => {
  expect(paneGridClass(0)).toBe('grid-cols-1 grid-rows-1');
  expect(paneGridClass(1)).toBe('grid-cols-1 grid-rows-1');
  expect(paneGridClass(2)).toBe('grid-cols-2 grid-rows-1');
  expect(paneGridClass(3)).toBe('grid-cols-3 grid-rows-1');
  expect(paneGridClass(4)).toBe('grid-cols-2 grid-rows-2');
  expect(MAX_PANES).toBe(4);
});

test('growing the layout shows hidden sessions first, then asks for new shells', () => {
  expect(resizePanes(['a'], 0, 4, ['b', 'c'])).toEqual({ panes: ['a', 'b', 'c'], missing: 1 });
  expect(resizePanes(['a', 'b'], 1, 3, [])).toEqual({ panes: ['a', 'b'], missing: 1 });
  expect(resizePanes(['a'], 0, 2, ['b', 'c'])).toEqual({ panes: ['a', 'b'], missing: 0 });
  // Never more than four, whatever is asked.
  expect(resizePanes(['a'], 0, 9, ['b', 'c', 'd', 'e'])).toEqual({ panes: ['a', 'b', 'c', 'd'], missing: 0 });
});

test('shrinking keeps the focused session on screen', () => {
  expect(resizePanes(['a', 'b', 'c', 'd'], 3, 1, [])).toEqual({ panes: ['d'], missing: 0 });
  expect(resizePanes(['a', 'b', 'c', 'd'], 2, 2, [])).toEqual({ panes: ['a', 'c'], missing: 0 });
  expect(resizePanes(['a', 'b', 'c'], 0, 2, [])).toEqual({ panes: ['a', 'b'], missing: 0 });
  // Shrinking never starts anything.
  expect(resizePanes(['a', 'b', 'c', 'd'], 0, 3, ['e']).missing).toBe(0);
});
