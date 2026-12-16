import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Copy, Eye, FileCode2, FolderOpen, Loader2, Pencil, Save, X } from 'lucide-react';
import { API_BASE } from '../WorktreeTile.tsx';
import { MarkdownRenderer } from '../MarkdownRenderer.tsx';
import { absolutePath, formatBytes, type CheckoutFile } from '../../file-view';

/** Fixed so a line number maps to a scroll offset. */
const LINE_HEIGHT = 18;

interface FileViewerProps {
  /** The worktree the file is in; absent for the project folder. */
  worktreeId?: string;
  rootPath: string;
  path: string;
  /** A line to show and mark, from a search result. */
  line?: number;
  /** Git status of the file (`M `, `??`…), shown as a badge. */
  status?: string;
  onClose: () => void;
  onNotice: (message: string) => void;
  /** After a save, so the explorer's badges catch up. */
  onSaved?: () => void;
  /** An unsaved edit from before a tab switch, put back when the file opens. */
  restoredEdit?: FileEdit;
  /** The unsaved edit as it changes (null once saved or dropped), so a tab switch keeps it. */
  onEditChange?: (edit: FileEdit | null) => void;
}

/** An edit in progress: the text, and the file's hash when editing began. */
export interface FileEdit { draft: string; baseHash: string }

function query(worktreeId: string | undefined, path: string): string {
  const params = new URLSearchParams({ path });
  if (worktreeId) params.set('worktreeId', worktreeId);
  return params.toString();
}

/**
 * One file of the tab's checkout over the terminals: text with line numbers,
 * images, Markdown preview, and quick edits. A save is refused when the file
 * changed on disk since it was opened (an agent may be editing it).
 */
export function FileViewer(props: FileViewerProps) {
  const { worktreeId, rootPath, path, line, status, onClose, onNotice, onSaved, onEditChange } = props;
  const restored = useRef(props.restoredEdit);
  const [file, setFile] = useState<CheckoutFile | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [imageUrl, setImageUrl] = useState('');
  const [preview, setPreview] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  /** The file's hash when editing began: a save is refused if the disk moved on. */
  const [baseHash, setBaseHash] = useState('');
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`${API_BASE}/api/checkout/file?${query(worktreeId, path)}`, { headers: { Origin: window.location.origin } });
      const payload = await response.json() as any;
      if (!response.ok) throw new Error(payload?.error || 'Unable to open the file');
      setFile(payload as CheckoutFile);
      setError('');
      setConflict(false);
      return payload as CheckoutFile;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open the file');
      return null;
    } finally {
      setLoading(false);
    }
  }, [worktreeId, path]);

  useEffect(() => {
    setEditing(false);
    setPreview(/\.(md|markdown)$/i.test(path));
    void load().then(loaded => {
      // Back from another tab: the edit continues where it was. Its base hash
      // is the old one, so a file an agent changed meanwhile still conflicts.
      const edit = restored.current;
      restored.current = undefined;
      if (!edit || loaded?.kind !== 'text') return;
      setDraft(edit.draft);
      setBaseHash(edit.baseHash);
      setEditing(true);
      setPreview(false);
    });
  }, [load, path]);

  // Images come through fetch (the API wants its Origin header) as a blob URL.
  useEffect(() => {
    if (file?.kind !== 'image') { setImageUrl(''); return; }
    let url = '';
    let disposed = false;
    void fetch(`${API_BASE}/api/checkout/image?${query(worktreeId, path)}`, { headers: { Origin: window.location.origin } })
      .then(response => (response.ok ? response.blob() : Promise.reject(new Error('Unable to load the image'))))
      .then(blob => {
        if (disposed) return;
        url = URL.createObjectURL(blob);
        setImageUrl(url);
      })
      .catch(err => { if (!disposed) setError(err instanceof Error ? err.message : 'Unable to load the image'); });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file, worktreeId, path]);

  // A search result: bring its line into view.
  useEffect(() => {
    if (!line || file?.kind !== 'text' || editing || preview) return;
    const box = scrollRef.current;
    if (box) box.scrollTop = Math.max(0, (line - 1) * LINE_HEIGHT - box.clientHeight / 3);
  }, [line, file, editing, preview]);

  const text = file?.kind === 'text' ? file.content : '';
  const lineCount = useMemo(() => (text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0), [text]);
  const numbers = useMemo(() => Array.from({ length: Math.max(1, lineCount) }, (_, index) => index + 1).join('\n'), [lineCount]);
  const dirty = editing && file?.kind === 'text' && draft !== file.content;

  // The parent keeps the unsaved edit, so switching tabs does not lose it.
  useEffect(() => {
    onEditChange?.(editing && dirty ? { draft, baseHash } : null);
  }, [editing, dirty, draft, baseHash, onEditChange]);

  const save = useCallback(async (overwrite = false) => {
    if (file?.kind !== 'text') return;
    setSaving(true);
    try {
      const response = await fetch(`${API_BASE}/api/checkout/file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
        body: JSON.stringify({ ...(worktreeId ? { worktreeId } : {}), path: file.path, content: draft, ...(overwrite ? {} : { baseHash: baseHash || file.hash }) }),
      });
      const payload = await response.json() as any;
      if (response.status === 409) { setConflict(true); return; }
      if (!response.ok) throw new Error(payload?.error || 'Unable to save');
      await load();
      setEditing(false);
      onNotice(`Saved ${file.path}`);
      onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save');
    } finally {
      setSaving(false);
    }
  }, [baseHash, draft, file, load, onNotice, onSaved, worktreeId]);

  const close = () => {
    if (dirty && !window.confirm('Close without saving your changes?')) return;
    onClose();
  };

  const startEditing = () => {
    if (file?.kind !== 'text') return;
    setDraft(file.content);
    setBaseHash(file.hash);
    setEditing(true);
    setPreview(false);
    setTimeout(() => editorRef.current?.focus(), 0);
  };

  const reveal = async () => {
    try {
      const response = await fetch(`${API_BASE}/api/files/reveal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: window.location.origin },
        body: JSON.stringify({ ...(worktreeId ? { worktreeId } : {}), path }),
      });
      if (!response.ok) throw new Error(((await response.json().catch(() => null)) as any)?.error || 'Unable to show the file');
    } catch (err) {
      onNotice(err instanceof Error ? err.message : 'Unable to show the file');
    }
  };

  const copyPath = async () => {
    const full = absolutePath(rootPath, path);
    try {
      await navigator.clipboard.writeText(full);
      onNotice(`Copied ${full}`);
    } catch {
      onNotice(full);
    }
  };

  const markdown = /\.(md|markdown)$/i.test(path);
  const button = 'flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-400 transition hover:bg-white/[0.07] hover:text-white disabled:opacity-40';

  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-[#0b0d12]" data-file-viewer={path}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-white/[0.08] bg-[#11151d] px-3" data-studio-art="archive">
        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-300" />
        <span className="min-w-0 truncate font-mono text-[11px] text-slate-200" title={absolutePath(rootPath, path)}>{path}</span>
        {status && <span className="shrink-0 rounded bg-amber-300/15 px-1 font-mono text-[9px] text-amber-200">{status.trim() || status}</span>}
        {file && <span className="shrink-0 text-[10px] text-slate-600">{formatBytes(file.size)}{file.kind === 'text' ? ` · ${file.eol.toUpperCase()}` : ''}{dirty ? ' · edited' : ''}</span>}
        <div className="ml-auto flex items-center gap-0.5">
          {file?.kind === 'text' && markdown && !editing && (
            <button type="button" onClick={() => setPreview(value => !value)} className={button} aria-pressed={preview} title="Rendered Markdown or its source">
              <Eye className="h-3 w-3" /> {preview ? 'Source' : 'Preview'}
            </button>
          )}
          {file?.kind === 'text' && !editing && (
            <button type="button" onClick={startEditing} className={button} data-edit-file title="Make a quick edit">
              <Pencil className="h-3 w-3" /> Edit
            </button>
          )}
          {editing && <>
            <button type="button" onClick={() => void save()} disabled={saving || !dirty} className={button + ' text-emerald-200'} data-save-file title="Save (Ctrl+S)">
              {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />} Save
            </button>
            <button type="button" onClick={() => { if (!dirty || window.confirm('Discard your changes?')) setEditing(false); }} className={button}>Cancel</button>
          </>}
          <button type="button" onClick={() => void reveal()} className={button} title="Show in the file manager"><FolderOpen className="h-3 w-3" /></button>
          <button type="button" onClick={() => void copyPath()} className={button} title="Copy the full path"><Copy className="h-3 w-3" /></button>
          <button type="button" onClick={close} className={button} title="Close the file" aria-label="Close the file" data-close-file><X className="h-3.5 w-3.5" /></button>
        </div>
      </div>

      {conflict && (
        <div className="flex shrink-0 items-center gap-2 border-b border-amber-300/25 bg-amber-300/10 px-3 py-1.5 text-[11px] text-amber-100" role="alert" data-file-conflict>
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1">The file changed on disk since you opened it (an agent may have edited it).</span>
          <button type="button" onClick={() => { void load().then(next => { if (next?.kind === 'text') { setDraft(next.content); setBaseHash(next.hash); } }); }} className="rounded border border-amber-200/30 px-2 py-0.5 hover:bg-amber-200/10">Reload theirs</button>
          <button type="button" onClick={() => void save(true)} className="rounded border border-amber-200/30 px-2 py-0.5 hover:bg-amber-200/10">Overwrite with mine</button>
        </div>
      )}
      {error && <div className="shrink-0 border-b border-rose-300/20 bg-rose-300/10 px-3 py-1.5 text-[11px] text-rose-200">{error}</div>}

      <div className="min-h-0 flex-1 overflow-auto" ref={scrollRef}>
        {loading && !file && <p className="flex items-center gap-2 p-4 text-[11px] text-slate-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Opening {path}</p>}
        {file?.kind === 'binary' && <p className="p-4 text-[11px] text-slate-500">Binary file ({formatBytes(file.size)}), not shown.</p>}
        {file?.kind === 'too-large' && <p className="p-4 text-[11px] text-slate-500">{formatBytes(file.size)} is too large to show here. Open it in your editor.</p>}
        {file?.kind === 'image' && (
          <div className="flex min-h-full items-center justify-center p-6" style={{ backgroundImage: 'repeating-conic-gradient(#ffffff08 0% 25%, transparent 0% 50%)', backgroundSize: '16px 16px' }}>
            {imageUrl ? <img src={imageUrl} alt={path} className="max-h-full max-w-full object-contain" /> : <Loader2 className="h-4 w-4 animate-spin text-slate-500" />}
          </div>
        )}
        {file?.kind === 'text' && editing && (
          <textarea
            ref={editorRef}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                if (dirty && !saving) void save();
              }
            }}
            spellCheck={false}
            className="h-full min-h-full w-full resize-none bg-transparent p-3 font-mono text-[12px] text-slate-100 outline-none"
            style={{ lineHeight: `${LINE_HEIGHT}px`, tabSize: 4 }}
            data-file-editor
          />
        )}
        {file?.kind === 'text' && !editing && preview && (
          <div className="mx-auto max-w-3xl p-6 text-sm"><MarkdownRenderer content={file.content} /></div>
        )}
        {file?.kind === 'text' && !editing && !preview && (
          <div className="relative flex min-w-max font-mono text-[12px]" style={{ lineHeight: `${LINE_HEIGHT}px` }}>
            {line && line <= lineCount && (
              <div className="pointer-events-none absolute inset-x-0 bg-amber-300/10" style={{ top: 8 + (line - 1) * LINE_HEIGHT, height: LINE_HEIGHT }} data-marked-line={line} />
            )}
            <pre className="sticky left-0 select-none border-r border-white/[0.06] bg-[#0b0d12] py-2 pl-3 pr-3 text-right text-slate-600">{numbers}</pre>
            <pre className="py-2 pl-3 pr-6 text-slate-200">{file.content || ' '}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
