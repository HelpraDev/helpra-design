import type { ReactNode } from "react";
import { useExitPresence } from "./useExitPresence.js";
import { projectCollapseDuration, tabContentDuration } from './motion.js';

export function CatalogPanel({ active, children }: { active: boolean; children: ReactNode }) {
  const present = useExitPresence(active, tabContentDuration);
  return present ? <div role="tabpanel" className="home-catalog-panel" inert={!active}
    data-active={active} aria-hidden={!active}>{children}</div> : null;
}

export function ProjectReveal({ id, expanded, children }: { id: string; expanded: boolean; children: ReactNode }) {
  const present = useExitPresence(expanded, projectCollapseDuration);
  return <div id={id} className="project-reveal" data-expanded={expanded} inert={!expanded} aria-hidden={!expanded}>
    <div className="project-reveal-content">{present && children}</div>
  </div>;
}
