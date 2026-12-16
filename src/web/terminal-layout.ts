/** Layout of the terminals shown in one agent tab (no DOM, so tests can import it). */

/** Most terminals shown at once: 1, 2 or 3 side by side, or a 2×2 grid. */
export const MAX_PANES = 4;

/** CSS grid for `count` panes. */
export function paneGridClass(count: number): string {
  if (count >= 4) return 'grid-cols-2 grid-rows-2';
  if (count === 3) return 'grid-cols-3 grid-rows-1';
  if (count === 2) return 'grid-cols-2 grid-rows-1';
  return 'grid-cols-1 grid-rows-1';
}

/**
 * The sessions to show when the layout changes to `count` panes: the focused
 * one always stays, and new slots take sessions that are running but hidden.
 * Returns the panes and how many slots still need a new shell.
 */
export function resizePanes(panes: string[], focused: number, count: number, hidden: string[]): { panes: string[]; missing: number } {
  const target = Math.max(1, Math.min(MAX_PANES, count));
  let next = panes.slice(0, target);
  const keep = panes[focused];
  if (keep && !next.includes(keep)) next[next.length - 1] = keep;
  for (const id of hidden) {
    if (next.length >= target) break;
    if (!next.includes(id)) next.push(id);
  }
  next = next.filter(Boolean);
  return { panes: next, missing: target - next.length };
}

