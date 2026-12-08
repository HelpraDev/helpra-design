import { useRef, type ReactNode } from 'react';
import { focusPickerOption } from './AgentPopover.js';
import { useScrollFade } from './useScrollFade.js';

export function AgentPickerList({ label, className, children }: {
  label: string; className: string; children: ReactNode;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const rows = useRef<HTMLDivElement>(null);
  useScrollFade(scroll, { bothEdges: true, contentRef: rows });
  return <div className="agent-picker-edges">
    <div ref={scroll} className="agent-picker-scroll helpra-scroll-edges"
      role="radiogroup" aria-label={label} onKeyDown={focusPickerOption}>
      <div ref={rows} className={`agent-picker-rows ${className}`}>{children}</div>
    </div>
  </div>;
}
