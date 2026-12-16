/// <reference types="vite/client" />
import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, X } from 'lucide-react';
import { version } from '../../../../package.json';
import { desktopAPI } from '../../desktop';
import type { DesktopUpdateState } from '../../desktop-types';

const labels = {
  idle: 'Software updates', checking: 'Checking GitHub Releases…', available: 'Update available',
  'not-available': 'You’re up to date', downloading: 'Downloading update', downloaded: 'Verified and ready',
  installing: 'Installing update…', error: 'Update failed', dev: 'Development build',
};

export function Updates({ open, setOpen }: { open: boolean; setOpen: (value: boolean) => void }) {
  const [state, setState] = useState<DesktopUpdateState>({ status: 'idle' });
  const dialog = useRef<HTMLDialogElement>(null);
  const { status, received, percent } = state;
  const ready = status === 'downloaded';
  const available = ready || status === 'available' || status === 'downloading';
  useEffect(() => {
    const unsubscribe = desktopAPI.onUpdaterState!(setState);
    const check = () => { if (window.__TAURI_INTERNALS__ && !import.meta.env.DEV) void desktopAPI.checkForUpdates!(); };
    const timer = setTimeout(check, 8000);
    const interval = setInterval(check, 6 * 60 * 60 * 1000);
    return () => { clearTimeout(timer); clearInterval(interval); unsubscribe?.(); };
  }, []);
  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    if (['idle', 'error', 'not-available'].includes(status)) void desktopAPI.checkForUpdates!();
  }, [open]);
  return <>
    <button title={'Software updates · v' + version} aria-label="Software updates" onClick={() => setOpen(true)}
      className={'flex items-center gap-1 rounded px-2 hover:bg-white/10 ' + (available ? 'text-teal-300' : 'text-slate-400')}>
      <ArrowDownToLine size={14} />{available && (ready ? 'Restart' : status === 'downloading' ? (percent ?? '…') + '%' : 'Update')}
    </button>
    <dialog ref={dialog} aria-labelledby="updates-title" onClose={() => setOpen(false)}
      className="m-auto w-[420px] max-w-[94vw] rounded-xl border border-white/15 bg-[#101d35] p-5 text-sm text-slate-200 shadow-2xl backdrop:bg-black/60">
      <div className="flex items-center gap-3">
        <img src="./art/avatar.png" alt="" className="h-12 w-12 object-contain [image-rendering:pixelated]" />
        <div className="flex-1"><div className="text-xs text-pink-300">ALISA STUDIO · v{version}</div>
          <h2 id="updates-title" className="font-semibold" aria-live="polite">{labels[status]} {state.version && '· v' + state.version}</h2></div>
        <button aria-label="Close updates" onClick={() => dialog.current?.close()}><X size={16} /></button>
      </div>
      {state.notes && <div className="mt-4 max-h-48 select-text overflow-auto whitespace-pre-wrap break-words rounded bg-black/20 p-3 text-xs leading-relaxed">{state.notes}</div>}
      {status === 'downloading' && <div className="mt-4"><progress aria-label="Download" max={100} value={percent} className="w-full accent-teal-300" />
        {((received || 0) / 1048576).toFixed(1)} MB {percent != null && ' · ' + percent + '%'}</div>}
      {status === 'error' && <p role="alert" className="mt-4 break-words text-xs text-rose-300">{state.message}</p>}
      {ready && <p className="mt-4 text-xs text-amber-200">Save your work and finish running agents first. Restarting will close all terminals and stop active tasks.</p>}
      <div className="mt-5 flex justify-end gap-3">
        <button className="px-2" onClick={() => dialog.current?.close()}>{available ? 'Later' : 'Close'}</button>
        {['idle', 'not-available', 'error', 'available', 'downloaded'].includes(status) &&
          <button className="rounded-md bg-teal-300 px-3 py-2 font-semibold text-slate-950 hover:bg-teal-200"
            onClick={() => void (ready ? desktopAPI.installUpdate!() : status === 'available' ? desktopAPI.downloadUpdate!() : desktopAPI.checkForUpdates!())}>
            {ready ? 'Install & restart' : status === 'available' ? 'Download update' : 'Check again'}</button>}
      </div>
    </dialog>
  </>;
}
