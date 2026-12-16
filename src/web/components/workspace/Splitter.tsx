import { useLayoutEffect, useRef, useState } from 'react';
import { readSetting, writeSetting } from '../../agent-workspace';

export function Splitter({ name, initial, right = false }: { name: string; initial: number; right?: boolean }) {
  const key = 'alisa.width.' + name;
  const ref = useRef<HTMLDivElement>(null);
  const start = useRef(0);
  const [width, setWidth] = useState(() => Number(readSetting(key)) || initial);
  const clamp = (value: number) => Math.max(164, Math.min(value, Math.floor(window.innerWidth * 0.29), 560));
  useLayoutEffect(() => {
    const handle = ref.current!;
    const panel = (right ? handle.nextElementSibling : handle.previousElementSibling) as HTMLElement;
    const apply = () => {
      panel.style.width = clamp(width) + 'px';
      panel.style.transitionProperty = 'opacity';
      handle.setAttribute('aria-valuenow', String(clamp(width)));
    };
    apply();
    window.addEventListener('resize', apply);
    return () => {
      window.removeEventListener('resize', apply);
      panel.style.removeProperty('width');
      panel.style.removeProperty('transition-property');
    };
  }, [width, right]);
  function save(value: number) {
    setWidth(clamp(value));
    writeSetting(key, String(clamp(value)));
  }
  return <div ref={ref} role="separator" aria-label={name} aria-orientation="vertical" tabIndex={0}
    className="relative z-10 -mx-[3px] w-[6px] shrink-0 cursor-col-resize touch-none select-none hover:bg-amber-300/40 focus-visible:bg-amber-300/50 max-md:hidden"
    onDoubleClick={() => save(initial)}
    onPointerDown={e => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      start.current = clamp(width) - e.clientX * (right ? -1 : 1);
    }}
    onPointerMove={e => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(clamp(start.current + e.clientX * (right ? -1 : 1)));
    }}
    onLostPointerCapture={() => save(width)}
    onKeyDown={e => {
      if (e.key === 'Home') save(initial);
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        save(clamp(width) + ((e.key === 'ArrowLeft') === right ? 16 : -16));
      }
    }} />;
}
