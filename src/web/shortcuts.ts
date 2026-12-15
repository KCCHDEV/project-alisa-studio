// The workspace's keyboard shortcuts. Agents run in terminals that need their
// keys (Esc, Shift+Tab, Ctrl+C/D/R/L/K/P… all mean something there), so app
// shortcuts use Ctrl+Shift+letter, Ctrl+Tab and Ctrl+digit only, and match the
// physical key (`code`), so they work with a Thai or any other layout.

export type ShortcutAction =
  | { type: 'palette' }
  | { type: 'new-agent' }
  | { type: 'launcher' }
  | { type: 'next-tab' }
  | { type: 'prev-tab' }
  | { type: 'tab'; index: number }
  | { type: 'changes' }
  | { type: 'explorer' }
  | { type: 'search-files' }
  | { type: 'close-tab' }
  | { type: 'help' };

export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

const WITH_SHIFT: Record<string, ShortcutAction> = {
  KeyP: { type: 'palette' },
  KeyN: { type: 'new-agent' },
  KeyT: { type: 'launcher' },
  KeyD: { type: 'changes' },
  KeyE: { type: 'explorer' },
  KeyF: { type: 'search-files' },
  KeyW: { type: 'close-tab' },
  Slash: { type: 'help' },
};

export function shortcutFor(event: KeyLike): ShortcutAction | null {
  if (event.altKey) return null;
  if (event.code === 'Tab' && event.ctrlKey && !event.metaKey) return { type: event.shiftKey ? 'prev-tab' : 'next-tab' };
  const mod = event.ctrlKey || event.metaKey;
  if (!mod) return null;
  if (!event.shiftKey) {
    const digit = /^Digit([1-9])$/.exec(event.code);
    return digit ? { type: 'tab', index: Number(digit[1]) - 1 } : null;
  }
  return WITH_SHIFT[event.code] ?? null;
}

/** For the shortcuts list and the palette's hints. */
export const SHORTCUT_LIST: Array<{ keys: string; label: string; action: ShortcutAction['type'] }> = [
  { keys: 'Ctrl+Shift+P', label: 'Jump to a tab, project or action', action: 'palette' },
  { keys: 'Ctrl+Shift+N', label: 'New agent in its own worktree', action: 'new-agent' },
  { keys: 'Ctrl+Shift+T', label: 'Start an agent or terminal in this tab', action: 'launcher' },
  { keys: 'Ctrl+Tab / Ctrl+Shift+Tab', label: 'Next / previous tab', action: 'next-tab' },
  { keys: 'Ctrl+1 … Ctrl+9', label: 'Go to tab 1 to 9 (1 is Alisa)', action: 'tab' },
  { keys: 'Ctrl+Shift+D', label: 'Changes of this worktree (diff, notes, commit, merge)', action: 'changes' },
  { keys: 'Ctrl+Shift+E', label: 'Show or hide the file explorer', action: 'explorer' },
  { keys: 'Ctrl+Shift+F', label: 'Search in the files of this tab', action: 'search-files' },
  { keys: 'Ctrl+Shift+W', label: 'Close this worktree tab (asks first)', action: 'close-tab' },
  { keys: 'Ctrl+Shift+/', label: 'Show these shortcuts', action: 'help' },
];

export function shortcutKeys(action: ShortcutAction['type']): string | undefined {
  return SHORTCUT_LIST.find(item => item.action === action)?.keys;
}

export interface PaletteItem {
  id: string;
  group: 'Tabs' | 'Projects' | 'Actions';
  label: string;
  detail?: string;
  keys?: string;
}

/**
 * Items whose label (or detail) contains the query's characters in order,
 * best first: a prefix, then a word start, then a tighter span. No query:
 * every item, in its order.
 */
export function rankPalette<T extends PaletteItem>(items: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const scored: Array<{ item: T; score: number; order: number }> = [];
  items.forEach((item, order) => {
    const score = Math.max(matchScore(item.label.toLowerCase(), needle), item.detail ? matchScore(item.detail.toLowerCase(), needle) - 5 : -1);
    if (score >= 0) scored.push({ item, score, order });
  });
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).map(entry => entry.item);
}

function matchScore(text: string, needle: string): number {
  const direct = text.indexOf(needle);
  if (direct === 0) return 100;
  if (direct > 0) return /[\s/\\_\-.]/.test(text[direct - 1]) ? 80 : 60;
  let position = -1;
  let first = -1;
  for (const char of needle) {
    position = text.indexOf(char, position + 1);
    if (position < 0) return -1;
    if (first < 0) first = position;
  }
  return Math.max(1, 40 - (position - first - needle.length));
}
