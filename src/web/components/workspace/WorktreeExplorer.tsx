import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  File,
  FileCode2,
  Folder,
  FolderOpen,
  GitBranch,
  Loader2,
  MoreHorizontal,
  RefreshCcw,
  Search,
} from 'lucide-react';
import { API_BASE } from '../WorktreeTile.tsx';
import { groupMatches, slashPath, visibleTree, type SearchMatch, type TreeNode } from '../../file-view';

interface WorktreeExplorerProps {
  worktreeId?: string;
  rootLabel: string;
  rootPath: string;
  branch: string;
  changedCount: number;
  /** Open a file of this checkout (at a line, from a search), with its git status. */
  onOpenFile: (path: string, line?: number, status?: string) => void;
  onNotice: (message: string) => void;
  /** Bumped by the workspace (a save, a commit) to load the tree again. */
  refreshKey?: number;
  /** Bumped by Ctrl+Shift+F: switch to content search and focus the box. */
  searchRequest?: number;
}

/** How often the tree reloads while shown: agents add and change files. */
const TREE_REFRESH_MS = 20_000;

/** Git porcelain codes reduced to the single letter badge the tree shows. */
function badgeFor(status: string | undefined): { text: string; className: string } | null {
  if (!status) return null;
  if (status.includes('?')) return { text: 'U', className: 'text-emerald-300' };
  if (status[0] === 'M' || status[1] === 'M') return { text: 'M', className: 'text-amber-300' };
  if (status[0] === 'A') return { text: 'A', className: 'text-emerald-300' };
  if (status[0] === 'D' || status[1] === 'D') return { text: 'D', className: 'text-rose-300' };
  if (status[0] === 'R' || status[0] === 'C') return { text: 'R', className: 'text-violet-300' };
  return null;
}

function iconFor(node: TreeNode) {
  if (node.type === 'directory') return Folder;
  return /\.(ts|tsx|js|jsx|rs|json|css|html|md|yml|yaml|toml|py|go)$/i.test(node.name) ? FileCode2 : File;
}

/**
 * Right-hand explorer of the active tab's checkout: the file tree with git
 * badges, a name filter or a content search, and a menu. A file opens in the
 * viewer over the terminals.
 */
export function WorktreeExplorer(props: WorktreeExplorerProps) {
  const { worktreeId, rootLabel, rootPath, branch, changedCount, onOpenFile, onNotice, refreshKey, searchRequest } = props;
  const filterRef = useRef<HTMLInputElement | null>(null);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [statuses, setStatuses] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [mode, setMode] = useState<'names' | 'contents'>('names');
  const [changedOnly, setChangedOnly] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['src', 'docs', 'tests']));
  const [search, setSearch] = useState<{ query: string; matches: SearchMatch[]; truncated: boolean; error?: string } | null>(null);
  const [searching, setSearching] = useState(false);
  const searchSeq = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = worktreeId ? `?worktreeId=${encodeURIComponent(worktreeId)}` : '';
      const response = await fetch(`${API_BASE}/api/files/tree${params}`, { headers: { Origin: window.location.origin } });
      const payload = await response.json() as any;
      if (!response.ok) throw new Error(payload?.error || 'Unable to load files');
      setTree(payload.files ?? []);
      setStatuses(payload.statuses ?? {});
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load files');
    } finally {
      setLoading(false);
    }
  }, [worktreeId]);

  useEffect(() => { void load(); }, [load, refreshKey]);
  useEffect(() => {
    if (!searchRequest) return;
    setMode('contents');
    setTimeout(() => { filterRef.current?.focus(); filterRef.current?.select(); }, 0);
  }, [searchRequest]);
  // Agents change files while you watch: reload now and then, and on focus.
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, TREE_REFRESH_MS);
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [load]);

  // Content search, a moment after typing stops.
  useEffect(() => {
    if (mode !== 'contents') return;
    const text = filter.trim();
    if (!text) { setSearch(null); setSearching(false); return; }
    const seq = ++searchSeq.current;
    setSearching(true);
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: text });
      if (worktreeId) params.set('worktreeId', worktreeId);
      void fetch(`${API_BASE}/api/checkout/search?${params}`, { headers: { Origin: window.location.origin } })
        .then(async response => {
          const payload = await response.json() as any;
          if (seq !== searchSeq.current) return;
          if (!response.ok) setSearch({ query: text, matches: [], truncated: false, error: payload?.error || 'Search failed' });
          else setSearch({ query: text, matches: payload.matches ?? [], truncated: payload.truncated === true });
        })
        .catch(err => { if (seq === searchSeq.current) setSearch({ query: text, matches: [], truncated: false, error: err instanceof Error ? err.message : 'Search failed' }); })
        .finally(() => { if (seq === searchSeq.current) setSearching(false); });
    }, 300);
    return () => clearTimeout(timer);
  }, [filter, mode, worktreeId]);

  const shown = useMemo(
    () => visibleTree(tree, { filter: mode === 'names' ? filter : '', changedOnly, statuses }),
    [tree, filter, mode, changedOnly, statuses],
  );
  const groups = useMemo(() => groupMatches(search?.matches ?? []), [search]);

  const toggle = (key: string) => {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const post = async (route: string, body: Record<string, unknown>) => {
    const response = await fetch(`${API_BASE}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(((await response.json().catch(() => null)) as any)?.error || 'Request failed');
  };

  const renderNodes = (nodes: TreeNode[], depth = 0): React.ReactNode => nodes.map(node => {
    const key = slashPath(node.path);
    if (shown && !shown.keep.has(key)) return null;
    const isOpen = expanded.has(key) || Boolean(shown?.open.has(key));
    const Icon = iconFor(node);
    const status = statuses[key];
    const badge = badgeFor(status);
    return (
      <div key={key}>
        <button
          type="button"
          onClick={() => (node.type === 'directory' ? toggle(key) : onOpenFile(key, undefined, status))}
          className="flex w-full items-center gap-1 rounded px-1 py-[3px] text-left text-[11px] text-slate-300 hover:bg-white/[0.05]"
          style={{ paddingLeft: `${depth * 10 + 4}px` }}
          title={key}
          data-tree-node={key}
        >
          {node.type === 'directory'
            ? <ChevronRight className={'h-3 w-3 shrink-0 text-slate-600 transition-transform ' + (isOpen ? 'rotate-90' : '')} />
            : <span className="w-3 shrink-0" />}
          {node.type === 'directory' && isOpen
            ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-sky-300" />
            : <Icon className="h-3.5 w-3.5 shrink-0 text-slate-500" />}
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {badge && <span className={`shrink-0 text-[10px] font-semibold ${badge.className}`}>{badge.text}</span>}
        </button>
        {node.type === 'directory' && node.children?.length ? (isOpen ? renderNodes(node.children, depth + 1) : null) : null}
      </div>
    );
  });

  const menuItem = 'flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] text-slate-300 hover:bg-white/[0.06]';

  return (
    <aside className="flex w-[300px] shrink-0 flex-col overflow-hidden border-l border-white/[0.08] bg-[#11151d]" data-explorer>
      <div className="relative flex h-11 shrink-0 items-center gap-1.5 border-b border-white/[0.07] px-3">
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-slate-200" title={rootPath}>{rootLabel}</span>
        {changedCount > 0 && <span className="shrink-0 rounded-full bg-amber-300/15 px-1.5 py-0.5 text-[9px] text-amber-200">{changedCount}</span>}
        <button type="button" onClick={() => void load()} className="shrink-0 rounded p-1 text-slate-600 hover:bg-white/[0.06] hover:text-slate-300" title="Refresh">
          <RefreshCcw className={'h-3.5 w-3.5 ' + (loading ? 'animate-spin' : '')} />
        </button>
        <button type="button" onClick={() => setMenuOpen(value => !value)} className="shrink-0 rounded p-1 text-slate-600 hover:bg-white/[0.06] hover:text-slate-300" title="More" aria-expanded={menuOpen} data-explorer-menu>
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
        {menuOpen && <>
          <div className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
          <div className="absolute right-2 top-10 z-40 w-56 overflow-hidden rounded-lg border border-white/10 bg-[#161b25] py-1 shadow-2xl" role="menu">
            <button type="button" role="menuitemcheckbox" aria-checked={changedOnly} className={menuItem} onClick={() => { setChangedOnly(value => !value); setMenuOpen(false); }} data-changed-only>
              {changedOnly ? <Check className="h-3 w-3 text-emerald-300" /> : <span className="w-3" />} Only changed files
            </button>
            <button type="button" role="menuitem" className={menuItem} onClick={() => { setMenuOpen(false); void post('/api/files/reveal', worktreeId ? { worktreeId } : {}).catch(err => onNotice(err instanceof Error ? err.message : 'Unable to open the folder')); }}>
              <FolderOpen className="h-3 w-3" /> Open folder in file manager
            </button>
            <button type="button" role="menuitem" className={menuItem} onClick={() => { setMenuOpen(false); void navigator.clipboard.writeText(rootPath).then(() => onNotice(`Copied ${rootPath}`), () => onNotice(rootPath)); }}>
              <Copy className="h-3 w-3" /> Copy folder path
            </button>
          </div>
        </>}
      </div>

      <div className="p-2">
        <label className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-black/30 px-2.5 py-1.5 text-xs text-slate-500 focus-within:border-white/20">
          {searching ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <Search className="h-3.5 w-3.5 shrink-0" />}
          <input
            ref={filterRef}
            value={filter}
            onChange={event => setFilter(event.target.value)}
            onKeyDown={event => { if (event.key === 'Escape') setFilter(''); }}
            placeholder={mode === 'names' ? 'Find files' : 'Search in files'}
            className="min-w-0 flex-1 bg-transparent text-xs text-slate-200 outline-none placeholder:text-slate-600"
            data-explorer-filter
          />
        </label>
        <div className="mt-1.5 flex overflow-hidden rounded-lg border border-white/[0.08] text-[10px]">
          {(['names', 'contents'] as const).map(value => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              aria-pressed={mode === value}
              className={'flex-1 py-1 transition ' + (mode === value ? 'bg-white/[0.08] text-white' : 'text-slate-500 hover:text-slate-300')}
              data-explorer-mode={value}
            >
              {value === 'names' ? 'Names' : 'Contents'}
            </button>
          ))}
        </div>
        {changedOnly && (
          <button type="button" onClick={() => setChangedOnly(false)} className="mt-1.5 w-full rounded bg-amber-300/10 px-2 py-1 text-left text-[10px] text-amber-200 hover:bg-amber-300/15">
            Showing changed files only · show all
          </button>
        )}
      </div>

      <div className="tab-scroll min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {error && <p className="px-2 py-2 text-[10px] text-rose-300">{error}</p>}
        {mode === 'contents' && filter.trim() ? (
          <div data-search-results>
            {search?.error && <p className="px-2 py-2 text-[10px] text-rose-300">{search.error}</p>}
            {search && !search.error && !search.matches.length && !searching && <p className="px-2 py-2 text-[10px] text-slate-600">No matches for “{search.query}”.</p>}
            {groups.map(group => (
              <div key={group.path} className="mb-1">
                <button type="button" onClick={() => onOpenFile(group.path, group.matches[0]?.line, statuses[group.path])} className="flex w-full items-center gap-1 rounded px-1.5 py-[3px] text-left text-[11px] text-slate-200 hover:bg-white/[0.05]" title={group.path}>
                  <FileCode2 className="h-3 w-3 shrink-0 text-slate-500" />
                  <span className="min-w-0 flex-1 truncate">{group.path}</span>
                  <span className="shrink-0 text-[9px] text-slate-600">{group.matches.length}</span>
                </button>
                {group.matches.map(match => (
                  <button
                    key={`${match.line}:${match.column}`}
                    type="button"
                    onClick={() => onOpenFile(match.path, match.line, statuses[match.path])}
                    className="flex w-full items-baseline gap-2 rounded py-[2px] pl-5 pr-1.5 text-left font-mono text-[10px] text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
                    data-search-match={`${match.path}:${match.line}`}
                  >
                    <span className="w-7 shrink-0 text-right text-slate-600">{match.line}</span>
                    <span className="min-w-0 truncate">{match.text.trim()}</span>
                  </button>
                ))}
              </div>
            ))}
            {search?.truncated && <p className="px-2 py-1 text-[10px] text-slate-600">Showing the first {search.matches.length} matches.</p>}
          </div>
        ) : <>
          {!error && !tree.length && !loading && <p className="px-2 py-2 text-[10px] text-slate-600">No files to show.</p>}
          {shown && !shown.keep.size && tree.length > 0 && <p className="px-2 py-2 text-[10px] text-slate-600">{changedOnly ? 'No changed files.' : 'No file names match.'}</p>}
          {loading && !tree.length && (
            <p className="flex items-center gap-1.5 px-2 py-2 text-[10px] text-slate-600"><Loader2 className="h-3 w-3 animate-spin" /> Loading files</p>
          )}
          {tree.length > 0 && renderNodes(tree)}
        </>}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 border-t border-white/[0.07] px-3 py-1.5 text-[10px] text-slate-600">
        <GitBranch className="h-3 w-3 shrink-0" />
        <span className="min-w-0 truncate">{branch || 'no branch'}</span>
      </div>
    </aside>
  );
}
