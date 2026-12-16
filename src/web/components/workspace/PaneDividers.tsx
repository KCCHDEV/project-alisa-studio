import { useLayoutEffect, useRef } from 'react';
import { readSetting, writeSetting } from '../../agent-workspace';

export function PaneDividers({ count }: { count: number }) {
  const columns = count === 3 ? 3 : 2;
  return <>
    <Divider count={count} slots={columns} index={1} />
    {columns === 3 && <Divider count={count} slots={3} index={2} />}
    {count === 4 && <Divider count={count} slots={2} index={1} horizontal />}
  </>;
}

function Divider({ count, slots, index, horizontal }: { count: number; slots: number; index: number; horizontal?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const key = 'alisa.grid.' + count + (horizontal ? '.y' : '.x') + index;
  const initial = 100 * index / slots;
  function adjust(value: number, persist = true) {
    const handle = ref.current!;
    const grid = handle.parentElement!;
    const prop = horizontal ? '--row' : '--col' + index;
    const sibling = parseFloat(grid.style.getPropertyValue('--col' + (3 - index))) || 100 * (3 - index) / slots;
    const min = slots === 3 && index === 2 ? sibling + 16 : 16;
    const max = slots === 3 && index === 1 ? sibling - 16 : 84;
    const pct = Math.min(max, Math.max(min, value));
    grid.style.setProperty(prop, pct + '%');
    if (horizontal) grid.style.gridTemplateRows = 'var(--row) minmax(0, 1fr)';
    else grid.style.gridTemplateColumns = slots === 3
      ? 'var(--col1) calc(var(--col2) - var(--col1)) minmax(0, 1fr)'
      : 'var(--col1) minmax(0, 1fr)';
    handle.style[horizontal ? 'top' : 'left'] = 'var(' + prop + ')';
    handle.setAttribute('aria-valuenow', String(Math.round(pct)));
    if (persist) writeSetting(key, String(pct));
  }
  useLayoutEffect(() => {
    const grid = ref.current!.parentElement!;
    adjust(Number(readSetting(key)) || initial, false);
    return () => {
      grid.style.removeProperty(horizontal ? '--row' : '--col' + index);
      grid.style.removeProperty(horizontal ? 'grid-template-rows' : 'grid-template-columns');
    };
  }, [key]);
  return <div ref={ref} role="separator" aria-orientation={horizontal ? 'horizontal' : 'vertical'}
    aria-label={horizontal ? 'Terminal rows' : 'Terminal column ' + index} tabIndex={0}
    className={'absolute z-10 touch-none hover:bg-amber-300/40 focus-visible:bg-amber-300/50 ' +
      (horizontal ? 'inset-x-0 -mt-1 h-2 cursor-row-resize' : 'inset-y-0 -ml-1 w-2 cursor-col-resize')}
    onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
    onPointerMove={e => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const rect = e.currentTarget.parentElement!.getBoundingClientRect();
      adjust(100 * (horizontal ? (e.clientY - rect.top) / rect.height : (e.clientX - rect.left) / rect.width));
    }}
    onDoubleClick={() => adjust(initial)}
    onKeyDown={e => {
      const delta = horizontal ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
      if (delta.includes(e.key)) {
        e.preventDefault();
        adjust(Number(e.currentTarget.getAttribute('aria-valuenow')) + (delta[0] === e.key ? -2 : 2));
      }
    }} />;
}
