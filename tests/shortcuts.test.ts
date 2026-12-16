import { test, expect } from 'bun:test';
import { rankPalette, shortcutFor, shortcutKeys, type KeyLike } from '../src/web/shortcuts.ts';

const key = (code: string, mods: Partial<KeyLike> = {}): KeyLike => ({ key: '', code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });

test('app shortcuts are Ctrl+Shift+letter, Ctrl+Tab and Ctrl+digit, by physical key', () => {
  expect(shortcutFor(key('KeyP', { ctrlKey: true, shiftKey: true }))).toEqual({ type: 'palette' });
  // A Thai layout gives another `key`; the physical key still counts.
  expect(shortcutFor({ ...key('KeyN', { ctrlKey: true, shiftKey: true }), key: 'ฮ' })).toEqual({ type: 'new-agent' });
  expect(shortcutFor(key('Tab', { ctrlKey: true }))).toEqual({ type: 'next-tab' });
  expect(shortcutFor(key('Tab', { ctrlKey: true, shiftKey: true }))).toEqual({ type: 'prev-tab' });
  expect(shortcutFor(key('Digit3', { ctrlKey: true }))).toEqual({ type: 'tab', index: 2 });
  expect(shortcutFor(key('Digit1', { metaKey: true }))).toEqual({ type: 'tab', index: 0 });
  expect(shortcutFor(key('Slash', { ctrlKey: true, shiftKey: true }))).toEqual({ type: 'help' });
});

test('keys the agents use in their terminals are left alone', () => {
  for (const code of ['KeyC', 'KeyD', 'KeyR', 'KeyL', 'KeyK', 'KeyP', 'KeyN', 'KeyT', 'KeyW', 'KeyZ']) {
    expect(shortcutFor(key(code, { ctrlKey: true }))).toBeNull();
  }
  expect(shortcutFor(key('Escape'))).toBeNull();
  expect(shortcutFor(key('Tab', { shiftKey: true }))).toBeNull();
  expect(shortcutFor(key('KeyC', { ctrlKey: true, shiftKey: true }))).toBeNull();
  expect(shortcutFor(key('KeyV', { ctrlKey: true, shiftKey: true }))).toBeNull();
  expect(shortcutFor(key('KeyP', { ctrlKey: true, shiftKey: true, altKey: true }))).toBeNull();
  expect(shortcutFor(key('Digit0', { ctrlKey: true }))).toBeNull();
  expect(shortcutKeys('changes')).toBe('Ctrl+Shift+D');
});

test('the palette ranks prefixes, then word starts, then scattered letters', () => {
  const items = [
    { id: '1', group: 'Tabs' as const, label: 'Main workspace' },
    { id: '2', group: 'Tabs' as const, label: 'Fix the login bug', detail: 'alisa/fix-login' },
    { id: '3', group: 'Actions' as const, label: 'Login settings' },
    { id: '4', group: 'Projects' as const, label: 'repo', detail: 'C:/work/flogin' },
  ];
  expect(rankPalette(items, '').map(item => item.id)).toEqual(['1', '2', '3', '4']);
  expect(rankPalette(items, 'login').map(item => item.id)).toEqual(['3', '2', '4']);
  expect(rankPalette(items, 'mws').map(item => item.id)).toEqual(['1']);
  expect(rankPalette(items, 'zzz')).toEqual([]);
});
