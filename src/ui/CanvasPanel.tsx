import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { motion } from './motion.js';
import { useExitPresence } from './useExitPresence.js';

export function CanvasPanel({ open, children, focusTarget }: { open: boolean; children: ReactNode; focusTarget?: string }) {
  const present = useExitPresence(open, motion.base);
  const wrapper = useRef<HTMLDivElement>(null);
  const ownedFocus = useRef(false);
  useLayoutEffect(() => {
    if (open || !ownedFocus.current) return;
    ownedFocus.current = false;
    if (focusTarget && (document.activeElement === document.body || wrapper.current?.contains(document.activeElement))) {
      document.querySelector<HTMLElement>(focusTarget)?.focus({ preventScroll: true });
    }
  }, [open, focusTarget]);
  return present && <div ref={wrapper} className="canvas-panel-transition" data-open={open} inert={!open}
    onFocusCapture={() => { ownedFocus.current = true; }} onBlurCapture={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) ownedFocus.current = false;
    }}>{children}</div>;
}
