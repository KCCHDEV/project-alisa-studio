import type { DesktopAPI, DesktopUpdateState } from './desktop-types';

let updaterCallbacks: Array<(state: DesktopUpdateState) => void> = [];
let currentState: DesktopUpdateState = { status: 'idle' };

function notifyUpdater(state: DesktopUpdateState) {
  currentState = state;
  updaterCallbacks.forEach((cb) => {
    try {
      cb(state);
    } catch (e) {
      console.error('Updater callback error:', e);
    }
  });
}

export function isTauriEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.__TAURI_INTERNALS__ ||
    window.location.hostname === 'tauri.localhost' ||
    window.location.protocol === 'tauri:' ||
    window.location.search.includes('preview=true')
  );
}

async function invokeTauriCommand<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
  if (!isTauriEnvironment()) return undefined;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<T>(cmd, args);
  } catch (err) {
    console.warn(`[Tauri] Invoke '${cmd}' error:`, err);
    return undefined;
  }
}

export const desktopAPI: DesktopAPI = {
  platform: typeof navigator === 'undefined'
    ? 'linux'
    : navigator.userAgent.includes('Mac')
      ? 'darwin'
      : navigator.userAgent.includes('Windows')
        ? 'win32'
        : 'linux',
  isDesktop: isTauriEnvironment(),
  isTauri: isTauriEnvironment(),

  async minimize() {
    await invokeTauriCommand('minimize_window');
  },

  async maximize() {
    await invokeTauriCommand('toggle_maximize_window');
  },

  async close() {
    await invokeTauriCommand('close_window');
  },

  async openFolderPicker(): Promise<string | null> {
    if (!isTauriEnvironment()) return null;
    try {
      return await invokeTauriCommand<string | null>('open_folder_dialog') || null;
    } catch (err) {
      console.warn('[Tauri] open_folder_dialog error:', err);
      return null;
    }
  },

  onTouchBarEvent(_callback) {
    // No-op on modern desktop
  },

  updateTouchBarStatus(_data) {
    // No-op on modern desktop
  },

  async checkForUpdates() {
    if (['checking', 'downloading', 'downloaded', 'installing'].includes(currentState.status)) return currentState;
    notifyUpdater({ status: 'checking' });
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<{ version: string; notes?: string } | null>('check_update');
      notifyUpdater(result ? { status: 'available', ...result } : { status: 'not-available' });
    } catch (error) {
      notifyUpdater({ status: 'error', message: String(error) });
    }
    return currentState;
  },

  async downloadUpdate() {
    if (currentState.status !== 'available') return currentState;
    const { version } = currentState;
    notifyUpdater({ ...currentState, status: 'downloading', received: 0 });
    try {
      const { invoke, Channel } = await import('@tauri-apps/api/core');
      const progress = new Channel<[number, number | null]>();
      progress.onmessage = ([received, total]) => {
        if (currentState.status === 'downloading' && currentState.version === version) {
          notifyUpdater({ ...currentState, received, percent: total ? Math.min(100, Math.floor(received * 100 / total)) : undefined });
        }
      };
      await invoke('download_update', { version, progress });
      notifyUpdater({ ...currentState, status: 'downloaded', percent: 100 });
    } catch (error) {
      notifyUpdater({ status: 'error', message: String(error) });
    }
    return currentState;
  },

  async installUpdate() {
    if (currentState.status !== 'downloaded') return currentState;
    notifyUpdater({ ...currentState, status: 'installing' });
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('install_update', { version: currentState.version });
    } catch (error) {
      notifyUpdater({ status: 'error', message: String(error) });
    }
    return currentState;
  },

  onUpdaterState(callback: (state: DesktopUpdateState) => void) {
    updaterCallbacks.push(callback);
    callback(currentState);
    return () => {
      updaterCallbacks = updaterCallbacks.filter((cb) => cb !== callback);
    };
  },
};

if (typeof window !== 'undefined') {
  window.desktopAPI = desktopAPI;
}
