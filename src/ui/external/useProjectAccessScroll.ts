import { useLayoutEffect, useRef } from "react";

const scrollFloor = "--account-scroll-floor";

type ScrollPosition = {
  scroller: Element;
  content: HTMLElement;
  blockPadding: number;
  top: number;
};

function captureScroll(section: HTMLElement | null): ScrollPosition | undefined {
  const main = section?.closest<HTMLElement>(".account-main");
  if (!main) return;
  const { overflowY, paddingBlockStart, paddingBlockEnd } = getComputedStyle(main);
  if (overflowY === "auto") {
    const content = section?.closest<HTMLElement>(".account-content");
    if (!content || main.scrollTop === 0) return;
    return {
      scroller: main, content, top: main.scrollTop,
      blockPadding: Number.parseFloat(paddingBlockStart) + Number.parseFloat(paddingBlockEnd),
    };
  }
  const scroller = document.scrollingElement;
  const content = main.closest<HTMLElement>(".account-shell");
  if (!scroller || !content || scroller.scrollTop === 0) return;
  return { scroller, content, top: scroller.scrollTop, blockPadding: 0 };
}

function retainScrollRange({ scroller, content, blockPadding, top }: ScrollPosition) {
  content.style.setProperty(scrollFloor, `${top + scroller.clientHeight - blockPadding}px`);
}

export function useProjectAccessScroll() {
  const section = useRef<HTMLElement>(null);
  const beforeCollapse = useRef<ScrollPosition>(undefined);
  const retained = useRef<ScrollPosition>(undefined);

  useLayoutEffect(() => {
    const main = section.current?.closest<HTMLElement>(".account-main");
    if (!main) return;

    const clear = () => {
      retained.current?.content.style.removeProperty(scrollFloor);
      retained.current = undefined;
    };
    const shrink = () => {
      const position = retained.current;
      if (!position) return;
      const top = position.scroller.scrollTop;
      if (top >= position.top) return;
      if (top === 0) clear();
      else {
        position.top = top;
        retainScrollRange(position);
      }
    };
    main.addEventListener("scroll", shrink, { passive: true });
    window.addEventListener("scroll", shrink, { passive: true });
    window.addEventListener("resize", clear);
    return () => {
      main.removeEventListener("scroll", shrink);
      window.removeEventListener("scroll", shrink);
      window.removeEventListener("resize", clear);
      clear();
    };
  }, []);

  useLayoutEffect(() => {
    const position = beforeCollapse.current;
    beforeCollapse.current = undefined;
    if (!position) return;

    // Keep the clicked row in place when removing details would shorten the scroll range.
    const { scroller, top } = position;
    if (top > scroller.scrollHeight - scroller.clientHeight) {
      retainScrollRange(position);
      retained.current = position;
    }
    if (top !== scroller.scrollTop) scroller.scrollTo({ top, behavior: "instant" });
  });

  return { section, beforeClosing: () => { beforeCollapse.current = captureScroll(section.current); } };
}
