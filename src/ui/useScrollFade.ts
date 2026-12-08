import { useLayoutEffect, type RefObject } from "react";

export function useScrollFade(
  ref: RefObject<HTMLElement | null>,
  { bothEdges = false, contentRef, enabled = true, resetKey }: {
    bothEdges?: boolean; contentRef?: RefObject<HTMLElement | null>; enabled?: boolean; resetKey?: string;
  } = {},
): void {
  useLayoutEffect(() => {
    const scroller = ref.current;
    if (!enabled || !scroller) return;
    if (resetKey !== undefined) scroller.scrollTop = 0;

    const updateEdges = (): void => {
      const { scrollTop, clientHeight, scrollHeight } = scroller;
      scroller.toggleAttribute("data-content-above", scrollTop > 0);
      if (bothEdges) {
        const content = contentRef?.current;
        // CSS scroll quantization can leave a fractional gap even on HiDPI displays.
        const below = content
          ? content.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom > 1
          : scrollHeight - clientHeight - scrollTop > 0.5;
        scroller.toggleAttribute("data-content-below", below);
      }
    };
    const updateSize = (): void => {
      const rightGutter = scroller.offsetWidth - scroller.clientWidth - scroller.clientLeft;
      scroller.style.setProperty("--fade-scrollbar-width", `${rightGutter}px`);
      scroller.toggleAttribute("data-overlay-scrollbar", rightGutter === 0);
      updateEdges();
    };
    const resize = new ResizeObserver(updateSize);
    const observeContent = (): void => {
      resize.disconnect();
      resize.observe(scroller);
      for (const child of scroller.children) resize.observe(child);
      updateSize();
    };
    const content = new MutationObserver(observeContent);
    content.observe(scroller, { childList: true });
    scroller.addEventListener("scroll", updateEdges, { passive: true });
    observeContent();

    return () => {
      content.disconnect();
      resize.disconnect();
      scroller.removeEventListener("scroll", updateEdges);
      scroller.removeAttribute("data-content-above");
      scroller.removeAttribute("data-content-below");
      scroller.removeAttribute("data-overlay-scrollbar");
      scroller.style.removeProperty("--fade-scrollbar-width");
    };
  }, [ref, bothEdges, contentRef, enabled, resetKey]);
}
