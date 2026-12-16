// The app window: whether it is in front, and files dropped from the file
// manager (Tauri gives their paths; a browser drop does not). The taskbar
// flash for agents is the Rust shell's (`flash_taskbar` in lib.rs).

import { coreAvailable } from './core-api';

let windowFocused = true;
let tracking: Promise<void> | null = null;

/**
 * Whether the app window is in front. WebView2 keeps `document.hasFocus()`
 * true (and fires no blur) after another app takes the foreground, so the
 * window's own focus events decide.
 */
export function appFocused(): boolean {
  return coreAvailable() ? windowFocused : document.hasFocus();
}

/** Start following the window's focus (once). */
export function trackAppFocus(): Promise<void> {
  if (!coreAvailable()) return Promise.resolve();
  tracking ??= (async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const current = getCurrentWindow();
      await current.onFocusChanged(({ payload }) => { windowFocused = payload; });
      windowFocused = await current.isFocused();
    } catch { /* Keep treating the window as in front. */ }
  })();
  return tracking;
}

/**
 * Paths as terminal input, the way a terminal pastes dropped files: quoted
 * when they hold a space or a shell character. Windows uses double quotes
 * (paths cannot contain one); elsewhere single quotes.
 */
export function terminalPathText(paths: string[], windows: boolean): string {
  return paths
    .filter(item => item && !/[\r\n\0]/.test(item))
    .map(item => {
      if (!/[\s'"&()[\]{};,$`@#%^!|<>*?~=]/.test(item)) return item;
      return windows ? `"${item}"` : `'${item.replace(/'/g, `'\\''`)}'`;
    })
    .join(' ');
}

export interface FileDragHandlers {
  over: (target: Element | null) => void;
  drop: (paths: string[], target: Element | null) => void;
  leave: () => void;
}

/** Files dragged over and dropped on the window, with the element under the pointer. */
export async function onFileDrag(handlers: FileDragHandlers): Promise<() => void> {
  if (!coreAvailable()) return () => undefined;
  try {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview');
    const at = (position: { x: number; y: number }) => {
      const ratio = window.devicePixelRatio || 1;
      return document.elementFromPoint(position.x / ratio, position.y / ratio);
    };
    return await getCurrentWebview().onDragDropEvent(event => {
      const payload = event.payload;
      if (payload.type === 'over' || payload.type === 'enter') handlers.over(at(payload.position));
      else if (payload.type === 'drop') handlers.drop(payload.paths, at(payload.position));
      else handlers.leave();
    });
  } catch {
    return () => undefined;
  }
}
