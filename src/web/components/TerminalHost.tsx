import { useEffect, useRef } from 'react';
import { terminalStore, useTerminalEntries } from '../terminal-store';

/**
 * Shows one terminal session's screen (xterm.js). The screen belongs to the
 * session, not to this view: unmounting only detaches it, so the session and
 * everything on its screen are still there when it is shown again.
 */
export function TerminalHost(props: { sessionId: string; focused?: boolean; className?: string }) {
  const { sessionId, focused = true, className } = props;
  const ref = useRef<HTMLDivElement | null>(null);
  // The store may learn the session a moment after the view asks for it.
  const known = useTerminalEntries().some(entry => entry.id === sessionId);

  useEffect(() => {
    const node = ref.current;
    if (!known || !node) return;
    return terminalStore.attach(sessionId, node, { focus: focused });
    // Attach once per session; focus is handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, known]);

  useEffect(() => {
    if (focused && known) terminalStore.focus(sessionId);
  }, [focused, known, sessionId]);

  return <div ref={ref} className={className} />;
}
