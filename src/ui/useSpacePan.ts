import { useEffect, useState } from 'react';
import { isTypingTarget } from './keyboardTarget.js';

export function useSpacePan(visible: boolean) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!visible) { setHeld(false); return; }
    function down(event: KeyboardEvent) {
      const target = event.composedPath()[0] ?? event.target;
      if (event.code !== 'Space' || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(target)) return;
      if (target instanceof Element && target.closest('button, a, [role="dialog"], [data-canvas-overlay]')) return;
      event.preventDefault();
      setHeld(true);
    }
    const release = () => setHeld(false);
    const up = (event: KeyboardEvent) => { if (event.code === 'Space') release(); };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', release);
    };
  }, [visible]);
  return held;
}
