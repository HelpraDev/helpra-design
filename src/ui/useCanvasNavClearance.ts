import { useLayoutEffect, useRef } from 'react';

export function useCanvasNavClearance(open: boolean) {
  const anchor = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = anchor.current;
    if (!open || !element) return;
    const canvas = element.closest('.editor-center');
    const toolbar = canvas?.querySelector('.editor-toolbar');
    if (!canvas || !toolbar) return;

    const place = () => {
      element.style.setProperty('--canvas-nav-tools-height', `${Math.ceil(toolbar.getBoundingClientRect().height)}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(canvas);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [open]);
  return anchor;
}
