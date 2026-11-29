import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ActiveAgentTarget } from '../contracts/agent-targets.js';
import type { useAgentDelivery } from './agentDelivery.js';
import { Icon, Notice } from './primitives.js';
import { usePopover } from './usePopover.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

export function AgentTargetChoices({ items, selected, disabled, webhook, onChoose }: {
  items: ActiveAgentTarget[]; selected?: string | null; disabled?: boolean; webhook?: boolean; onChoose(ideId: string): void;
}) {
  const { language } = useWorkbenchLanguage();
  const choices = items.map(item => ({ id: item.ideId, label: item.ideLabel, agentName: item.currentAgent.agentName }));
  return (
    <div className="ide-picker-list" role="radiogroup" aria-label={webhook
      ? (language === 'en' ? 'Delivery channel' : 'Канал доставки')
      : (language === 'en' ? 'Active IDE' : 'Активная IDE')}>
      {[...choices, ...(webhook ? [{ id: 'webhook', label: 'Webhook', agentName: '' }] : [])].map(item => {
        const checked = item.id === selected;
        return (
          <button key={item.id} type="button" role="radio" aria-checked={checked}
            className={`ide-picker-option ${checked ? 'selected' : ''}`}
            disabled={disabled} onClick={() => onChoose(item.id)}>
            <span className="ide-picker-option-copy">
              <strong>{item.label}</strong>
              {item.agentName && <small>{item.agentName}</small>}
            </span>
            {checked && <Icon name="check" size={14} />}
          </button>
        );
      })}
    </div>
  );
}

export function AgentDeliveryControl({ delivery }: { delivery: ReturnType<typeof useAgentDelivery> }) {
  const { language } = useWorkbenchLanguage();
  const menu = usePopover(false);
  const { ref: triggerRef, 'aria-expanded': expanded } = menu.trigger;
  const { ref: panelRef } = menu.panel;
  const open = expanded && Boolean(delivery.target);
  const [error, setError] = useState(false);
  const webhook = Boolean(delivery.targets.webhook);
  const label = language === 'en' ? 'Send to agent' : 'Отправить агенту';
  const pickerLabel = webhook ? (language === 'en' ? 'Select delivery channel' : 'Выбрать канал доставки')
    : (language === 'en' ? 'Select IDE' : 'Выбрать IDE');

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!open || !trigger || !panel) return;
    const place = () => {
      const margin = 8;
      const gap = 8;
      const anchor = trigger.getBoundingClientRect();
      const { width, height } = panel.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      const bottom = clientHeight - margin;
      const below = anchor.bottom + gap;
      const above = anchor.top - gap - height;
      const top = below + height > bottom && above >= margin ? above : below;
      panel.style.left = `${Math.max(margin, Math.min(anchor.left, clientWidth - width - margin))}px`;
      panel.style.top = `${Math.max(margin, Math.min(top, bottom - height))}px`;
    };
    const observer = new ResizeObserver(place);
    observer.observe(trigger);
    observer.observe(panel);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    place();
    panel.querySelector<HTMLButtonElement>('button[aria-checked="true"]:enabled')?.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, triggerRef, panelRef]);

  return (
    <div className="agent-delivery-controls">
      <label className="agent-delivery-check">
        <input type="checkbox" checked={delivery.checked} disabled={!delivery.target}
          onChange={event => delivery.setRequested(event.target.checked)} />
        <span aria-hidden="true"><Icon name="check" size={12} /></span>
        {label}
      </label>
      {delivery.target && (
        <div className="agent-delivery-picker">
          <button type="button" {...menu.trigger} aria-label={pickerLabel}>
            {delivery.target.ideLabel}
            <Icon name="arrow" size={11} />
          </button>
          {open && createPortal(<div {...menu.panel} className="ide-picker-popover agent-delivery-popover" data-canvas-overlay="">
            <AgentTargetChoices items={delivery.targets.activeIdeTargets} selected={delivery.target.ideId} webhook={webhook}
              disabled={delivery.selecting}
              onChoose={id => {
                setError(false);
                void delivery.select(id).then(menu.close, () => setError(true));
              }} />
          </div>, triggerRef.current?.closest('dialog[open]') ?? document.body)}
        </div>
      )}
      {error && <Notice error>{language === 'en' ? 'IDE is unavailable.' : 'IDE недоступна.'}</Notice>}
    </div>
  );
}
