import { useLayoutEffect, useRef } from "react";
import { motion, reducedMotionQuery } from "./motion.js";
import { useStartupOpening } from "./StartupSplash.js";

const skeletonDelayMs = 1_000;

/** Keep the pending surface blank for quick loads and release only its decorative pixels on exit. */
export function useDeferredSkeleton<T extends HTMLElement>(startedAt?: number) {
  const ref = useRef<T>(null);
  const startup = useStartupOpening();
  useLayoutEffect(() => {
    const skeleton = ref.current;
    if (startup || !skeleton) return;
    delete skeleton.dataset.skeletonVisible;
    const preference = matchMedia(reducedMotionQuery);
    const reveal = setTimeout(() => {
      skeleton.dataset.skeletonVisible = "";
      if (!preference.matches) skeleton.animate([{ opacity: 0 }, { opacity: 1 }], motion.base);
    }, startedAt === undefined ? skeletonDelayMs : Math.max(0, startedAt + skeletonDelayMs - performance.now()));
    return () => {
      clearTimeout(reveal);
      if (preference.matches || !skeleton.hasAttribute("data-skeleton-visible") || !skeleton.isConnected) return;
      const { x, y, width, height } = skeleton.getBoundingClientRect();
      const opacity = getComputedStyle(skeleton).opacity;
      if (!width || !height || Number(opacity) <= 0) return;
      const exiting = skeleton.cloneNode(true);
      if (!(exiting instanceof HTMLElement)) return;
      exiting.setAttribute("aria-hidden", "true");
      exiting.inert = true;
      exiting.dataset.skeletonLeaving = "";
      Object.assign(exiting.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, opacity });
      document.body.append(exiting);
      const animation = exiting.animate([{ opacity }, { opacity: 0 }], { duration: motion.base, fill: "forwards" });
      void animation.finished.then(() => exiting.remove(), () => exiting.remove());
    };
  }, [startedAt, startup]);
  return ref;
}
