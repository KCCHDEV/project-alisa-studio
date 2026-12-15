import { useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Search, X } from 'lucide-react';
import { rankPalette, SHORTCUT_LIST, type PaletteItem } from '../../shortcuts';

export type PaletteEntry = PaletteItem & { run: () => void };

/** Jump to any tab, project or action by typing (Ctrl+Shift+P). */
export function CommandPalette(props: { items: PaletteEntry[]; onClose: () => void }) {
  const { items, onClose } = props;
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const shown = useMemo(() => rankPalette(items, query), [items, query]);

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => { setSelected(0); }, [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-palette-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const choose = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onClose();
    entry.run();
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/50 px-4 pt-[12vh]" onMouseDown={onClose} data-command-palette>
      <div className="w-full max-w-xl overflow-hidden rounded-xl border border-white/10 bg-[#141922] shadow-2xl" onMouseDown={event => event.stopPropagation()}>
        <label className="flex items-center gap-2 border-b border-white/[0.08] px-3 py-2.5">
          <Search className="h-4 w-4 text-slate-500" />
          <input
            ref={inputRef}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'ArrowDown') { event.preventDefault(); setSelected(value => Math.min(shown.length - 1, value + 1)); }
              else if (event.key === 'ArrowUp') { event.preventDefault(); setSelected(value => Math.max(0, value - 1)); }
              else if (event.key === 'Enter') { event.preventDefault(); choose(shown[selected]); }
              else if (event.key === 'Escape') { event.preventDefault(); onClose(); }
            }}
            placeholder="Go to a tab, open a project, or run an action…"
            className="min-w-0 flex-1 bg-transparent text-sm text-slate-100 outline-none placeholder:text-slate-600"
            data-palette-input
          />
          <kbd className="rounded border border-white/10 px-1.5 text-[10px] text-slate-500">Esc</kbd>
        </label>
        <div ref={listRef} className="max-h-[50vh] overflow-y-auto py-1" role="listbox">
          {!shown.length && <p className="px-3 py-3 text-[12px] text-slate-500">Nothing matches “{query}”.</p>}
          {shown.map((entry, index) => {
            const header = !query && (index === 0 || shown[index - 1].group !== entry.group);
            return (
              <div key={entry.id}>
                {header && <p className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-slate-600">{entry.group}</p>}
                <button
                  type="button"
                  role="option"
                  aria-selected={index === selected}
                  onMouseMove={() => setSelected(index)}
                  onClick={() => choose(entry)}
                  className={'flex w-full items-center gap-3 px-3 py-1.5 text-left text-[12px] ' + (index === selected ? 'bg-white/[0.08] text-white' : 'text-slate-300')}
                  data-palette-index={index}
                  data-palette-item={entry.id}
                >
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                  {entry.detail && <span className="max-w-[45%] shrink-0 truncate text-[10px] text-slate-500">{entry.detail}</span>}
                  {entry.keys && <kbd className="shrink-0 rounded border border-white/10 px-1.5 text-[10px] text-slate-500">{entry.keys}</kbd>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Every shortcut of the workspace (Ctrl+Shift+/). */
export function ShortcutsHelp(props: { onClose: () => void }) {
  const { onClose } = props;
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // Focus moves into the list (it may have been in a terminal, which would
  // keep Esc), and Esc is taken before anything else sees it.
  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      returnTo?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onMouseDown={onClose} data-shortcuts-help>
      <div role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" className="w-full max-w-lg rounded-xl border border-white/10 bg-[#141922] shadow-2xl" onMouseDown={event => event.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-white/[0.08] px-4 py-3">
          <Keyboard className="h-4 w-4 text-sky-300" />
          <h2 className="flex-1 text-sm font-semibold text-slate-100">Keyboard shortcuts</h2>
          <button ref={closeRef} type="button" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200" aria-label="Close"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-1 px-4 py-3">
          {SHORTCUT_LIST.map(item => (
            <div key={item.keys} className="flex items-center gap-3 text-[12px]">
              <kbd className="w-48 shrink-0 rounded border border-white/10 bg-black/30 px-1.5 py-0.5 text-center text-[10px] text-slate-300">{item.keys}</kbd>
              <span className="text-slate-300">{item.label}</span>
            </div>
          ))}
          <p className="pt-2 text-[10px] text-slate-500">Other keys go to the terminal: Esc, Shift+Tab, Ctrl+C and the rest belong to the agent running there.</p>
        </div>
      </div>
    </div>
  );
}
