import { useLayoutEffect, useRef, type ReactNode } from "react";

/** Measured in list coordinates so scrolling the rail moves its items and indicator together. */
export function SlidingNavigation({ label, children, overview = false, visible = true }: {
  label: string; children: ReactNode; overview?: boolean; visible?: boolean;
}) {
  const list = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLDivElement>(null);
  const initialized = useRef(false);

  useLayoutEffect(() => {
    const container = list.current;
    const indicator = pill.current;
    if (!container || !indicator) return;
    const measure = () => {
      const item = container.querySelector<HTMLElement>("button[aria-current]");
      if (!item || !item.offsetHeight) {
        indicator.hidden = true;
        initialized.current = false;
        return;
      }
      indicator.hidden = false;
      indicator.style.transition = initialized.current ? "" : "none";
      indicator.style.transform = `translate3d(0, ${item.offsetTop}px, 0)`;
      indicator.style.height = `${item.offsetHeight}px`;
      initialized.current = true;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const item of container.querySelectorAll("button")) observer.observe(item);
    return () => observer.disconnect();
  }, [children]);

  return (
    <nav className={`ds-nav${overview ? " ds-nav--overview" : ""}`} id={overview ? undefined : "ds-nav"}
      aria-label={label} inert={!visible}>
      <div className="ds-nav__list" ref={list}>
        <div className="ds-nav__pill" ref={pill} aria-hidden="true" hidden />
        {children}
      </div>
    </nav>
  );
}
