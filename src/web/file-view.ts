// Helpers for the workspace explorer and file viewer (no React, so they are
// unit-tested).

export interface SearchMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export type CheckoutFile =
  | { kind: 'text'; path: string; size: number; content: string; hash: string; eol: 'crlf' | 'lf' }
  | { kind: 'image'; path: string; size: number; mime: string }
  | { kind: 'binary' | 'too-large'; path: string; size: number };

export interface TreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  children?: TreeNode[];
}

/** Forward slashes, as git and the explorer's keys use them. */
export function slashPath(value: string): string {
  return value.split('\\').join('/');
}

/** The absolute path of a file in a checkout, spelled the way the checkout's root is. */
export function absolutePath(root: string, rel: string): string {
  const windows = /^[a-z]:[\\/]/i.test(root) || root.includes('\\');
  const sep = windows ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  const tail = rel.split(/[\\/]+/).filter(Boolean).join(sep);
  return tail ? `${base}${sep}${tail}` : base;
}

/** Search matches grouped by file, files in the order they were found. */
export function groupMatches(matches: SearchMatch[]): Array<{ path: string; matches: SearchMatch[] }> {
  const groups = new Map<string, SearchMatch[]>();
  for (const match of matches) {
    const list = groups.get(match.path);
    if (list) list.push(match); else groups.set(match.path, [match]);
  }
  return [...groups].map(([path, list]) => ({ path, matches: list }));
}

/**
 * The folders to show open: those the user opened, plus, while filtering, the
 * ancestors of every node whose name matches. Keys are paths, so two folders
 * with the same name are separate.
 */
export function visibleTree(nodes: TreeNode[], options: { filter?: string; changedOnly?: boolean; statuses?: Record<string, string> }): { keep: Set<string>; open: Set<string> } | null {
  const query = options.filter?.trim().toLowerCase() ?? '';
  const changed = options.changedOnly ? new Set(Object.keys(options.statuses ?? {}).map(slashPath)) : null;
  if (!query && !changed) return null;
  const keep = new Set<string>();
  const open = new Set<string>();
  const walk = (list: TreeNode[], ancestors: string[]): void => {
    for (const node of list) {
      const key = slashPath(node.path);
      const nameHit = !query || node.name.toLowerCase().includes(query);
      const changeHit = !changed || (node.type === 'file' && changed.has(key));
      if (nameHit && changeHit && (node.type === 'file' || !changed)) {
        keep.add(key);
        for (const ancestor of ancestors) { keep.add(ancestor); open.add(ancestor); }
      }
      if (node.children?.length) walk(node.children, [...ancestors, key]);
    }
  };
  walk(nodes, []);
  return { keep, open };
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
