import type { ReactNode, Ref } from "react";
import { SlidingRail } from "../../SlidingRail.js";

export function SlidingNavigation({ label, children, overview = false, visible = true, navRef }: {
  label: string; children: ReactNode; overview?: boolean; visible?: boolean; navRef?: Ref<HTMLElement>;
}) {
  return <nav className={`ds-nav${overview ? " ds-nav--overview" : ""}`} id={overview ? undefined : "ds-nav"}
    aria-label={label} inert={!visible} ref={navRef}>
    <SlidingRail className="ds-nav__list">{children}</SlidingRail>
  </nav>;
}
