import { useEffect, useState } from "react";
import { reducedMotionQuery } from './motion.js';

// Keep exiting content mounted just long enough to finish its CSS transition.
export function useExitPresence(open: boolean, duration: number) {
  const [retained, setRetained] = useState(open);
  useEffect(() => {
    const preference = globalThis.matchMedia?.(reducedMotionQuery);
    if (open || !preference || preference.matches) {
      setRetained(open);
      return;
    }
    if (!retained) return;
    const timer = setTimeout(() => setRetained(false), duration);
    const reduce = () => { if (preference.matches) setRetained(false); };
    preference.addEventListener('change', reduce);
    return () => { clearTimeout(timer); preference.removeEventListener('change', reduce); };
  }, [open, retained, duration]);
  return open || retained;
}
