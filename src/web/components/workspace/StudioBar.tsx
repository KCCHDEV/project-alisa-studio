import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Minus, PanelLeft, Square, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { coreAvailable } from '../../core-api';
import { Updates } from './Updates';
import { Quota } from './Quota';

type Menus = Record<string, Record<string, () => void>>;
const native = coreAvailable() && window.__TAURI_INTERNALS__ && navigator.userAgent.includes('Windows') ? getCurrentWindow() : null;

export function StudioBar({ toggle, menus, back, forward }: {
  toggle: () => void; menus: Menus; back?: () => void; forward?: () => void;
}) {
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [menu, setMenu] = useState('');
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void native?.setDecorations(false).catch(console.error);
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setMenu(''); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(''); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  return <div className="flex h-9 shrink-0 select-none items-stretch border-b border-white/10 bg-[#0b162b] pl-1 text-xs text-slate-300">
    <button title="Toggle sidebar" className="px-2 hover:bg-white/10" onClick={toggle}><PanelLeft size={15} /></button>
    <button title="Back" disabled={!back} className="px-2 hover:bg-white/10 disabled:opacity-30" onClick={back}><ChevronLeft size={14} /></button>
    <button title="Forward" disabled={!forward} className="px-2 hover:bg-white/10 disabled:opacity-30" onClick={forward}><ChevronRight size={14} /></button>
    <div className="flex" ref={root}>
      {Object.entries(menus).map(([name, actions]) => <div className="relative" key={name}>
        <button aria-expanded={menu === name} className="h-full px-2.5 hover:bg-white/10 aria-expanded:bg-white/10"
          onMouseDown={e => e.preventDefault()} onClick={() => setMenu(menu === name ? '' : name)}>{name}</button>
        {menu === name && <div className="absolute left-0 top-full z-[90] w-52 rounded-md border border-white/15 bg-[#10213d] p-1 shadow-xl">
          {Object.entries(name === 'Help' ? { ...actions, 'Check for updates…': () => setUpdatesOpen(true) } : actions).map(([label, action]) => <button key={label} onMouseDown={e => e.preventDefault()}
            onClick={() => { setMenu(''); action(); }} className="block w-full rounded px-3 py-2 text-left hover:bg-white/10">{label}</button>)}
        </div>}
      </div>)}
    </div>
    <div className="flex-1" data-tauri-drag-region="" />
    <Updates open={updatesOpen} setOpen={setUpdatesOpen} />
    <Quota />
    {native && <>
      <button title="Minimize" className="px-4 hover:bg-white/10" onClick={() => void native.minimize()}><Minus size={13} /></button>
      <button title="Maximize / Restore" className="px-4 hover:bg-white/10" onClick={() => void native.toggleMaximize()}><Square size={12} /></button>
      <button title="Close" className="px-4 hover:bg-red-600" onClick={() => void native.close()}><X size={15} /></button>
    </>}
  </div>;
}
