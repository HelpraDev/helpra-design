import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AgentPickerLayout } from './AgentPopover.js';
import { agentDeliveryCopy } from './agentDeliveryCopy.js';
import { Button } from './primitives.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export function useAgentPickerSubview(bindingOpen: boolean) {
  const layout = useContext(AgentPickerLayout);
  const [showDetails, setShowDetails] = useState(false);
  const restoreFocus = useRef<'details' | 'binding'>(null);
  const view = showDetails ? 'details' : bindingOpen && layout?.compactBinding ? 'binding' : 'list';
  useLayoutEffect(() => {
    const previous = restoreFocus.current;
    if (!previous || view !== 'list') return;
    restoreFocus.current = null;
    const popup = layout?.panel.current;
    const search = popup?.querySelector<HTMLElement>('input[type="search"]');
    const firstOption = popup?.querySelector<HTMLElement>('[role="radio"]:enabled');
    const listFocus = firstOption?.matches('.current-agent-choice:only-child') ? search ?? firstOption : firstOption;
    const primary = previous === 'details' ? popup?.querySelector<HTMLElement>('[data-picker-status-details]') : listFocus;
    const target = primary ?? search ?? popup?.querySelector<HTMLElement>('input, button:enabled');
    target?.focus({ preventScroll: true });
  }, [layout, view]);
  return {
    view, openDetails: () => setShowDetails(true), back: () => {
      if (view === 'list') return;
      restoreFocus.current = view;
      if (view === 'details') setShowDetails(false);
      else layout?.clearCompactBinding();
    },
  };
}

export function AgentPickerSubview({ title, onBack, children, initialFocus }: {
  title: string; onBack(): void; children: ReactNode; initialFocus: string;
}) {
  const { language } = useWorkbenchLanguage();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>(initialFocus)?.focus({ preventScroll: true });
  }, [initialFocus]);
  return <div className="agent-picker-subview" ref={ref}>
    <div className="agent-picker-subview-header">
      <strong>{title}</strong>
      <Button variant="ghost" icon="arrowLeft" onClick={onBack}>{agentDeliveryCopy[language].backToList}</Button>
    </div>
    {children}
  </div>;
}
