import { Button as UiButton, useOverlayDismissal } from "@helpra/ui/primitives";
import { createContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useCanvasSurface } from './external/canvas-surface.js';
import { usePopover } from './usePopover.js';
import { observeOverlayTheme, overlayPortal } from './useAnchoredOverlay.js';
import { observePickerPlacement } from './agentPickerPlacement.js';
import './agent-target-picker.css';

export const AgentPickerLayout = createContext<{
  panel: RefObject<HTMLDivElement | null>;
  compactBinding: boolean;
  clearCompactBinding(): void;
} | null>(null);

function initialPickerFocus(popup: HTMLDivElement): HTMLElement {
  const checked = popup.querySelector<HTMLButtonElement>('button[aria-checked="true"]:enabled');
  const list = popup.querySelector<HTMLElement>('.agent-picker-scroll');
  if (list) {
    const viewport = list.getBoundingClientRect();
    const card = popup.getBoundingClientRect();
    const fits = (option: HTMLElement) => {
      const row = option.getBoundingClientRect();
      return row.top >= Math.max(viewport.top, card.top) && row.bottom <= Math.min(viewport.bottom, card.bottom) + 0.5;
    };
    if (checked && fits(checked)) return checked;
    const first = Array.from(list.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled')).find(fits);
    return popup.querySelector<HTMLInputElement>('input[type="search"]') ?? first
      ?? popup.querySelector<HTMLElement>('input, button:enabled') ?? popup;
  }
  return checked ?? popup.querySelector<HTMLElement>('input, button:enabled') ?? popup;
}

export function focusPickerOption(event: KeyboardEvent<HTMLElement>) {
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role=radio]:enabled'));
  const index = options.findIndex(option => option === event.target);
  const last = options.length - 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : event.key === 'ArrowDown' ? (index + 1) % options.length
      : event.key === 'ArrowUp' ? (index <= 0 ? last : index - 1) : -1;
  if (next >= 0) {
    event.preventDefault();
    event.stopPropagation();
    const option = options[next];
    if (event.currentTarget.classList.contains('agent-picker-scroll')) {
      option?.focus({ preventScroll: true });
      option?.scrollIntoView({ block: 'nearest' });
    } else {
      option?.focus();
    }
  }
}

export function AgentPopover({ label, title, tooltip, triggerContent, status, compact, dot, connectionHelp, connectionPicker,
  disabled, onOpenChange, children }: {
  label: string;
  title?: string;
  tooltip?: string;
  status?: 'detected' | 'loading' | 'none';
  compact?: boolean;
  dot?: boolean;
  connectionHelp?: boolean;
  connectionPicker?: boolean;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerContent: ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const { portal, visible } = useCanvasSurface();
  const [peek, setPeek] = useState(false);
  const [compactBinding, setCompactBinding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const ignoreFocus = useRef(false);
  const menu = usePopover(false, { nested: true });
  const { ref: trigger, 'aria-expanded': pinned } = menu.trigger;
  const { ref: panel } = menu.panel;
  const open = visible && !disabled && (pinned || Boolean(connectionHelp && peek));
  const isPinned = visible && !disabled && pinned;
  useEffect(() => { if (!open) setCompactBinding(false); }, [open]);
  const close = menu.close;
  useEffect(() => { if (disabled && pinned) close(); }, [disabled, pinned, close]);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => { onOpenChangeRef.current?.(isPinned); }, [isPinned]);
  const indicator = status !== undefined;
  const align = indicator || dot ? 'end' : 'start';
  const anchor = open ? trigger.current : null;
  const container = anchor ? overlayPortal(anchor, portal) : null;
  const modalOwner = anchor?.closest('[data-modal-id]')?.getAttribute('data-modal-id') ?? undefined;
  useLayoutEffect(() => {
    const popup = panel.current;
    if (!container || !anchor || !popup) return;
    popup.showPopover?.();
    const stopTheme = observeOverlayTheme(anchor, popup);
    const stopPlacement = observePickerPlacement(anchor, popup, align, connectionPicker ? 12 : 8,
      () => setCompactBinding(true));
    return () => {
      stopPlacement();
      stopTheme();
      if (popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [anchor, connectionPicker, container, align, panel]);
  const show = () => { clearTimeout(timer.current); setPeek(true); };
  const hide = () => { clearTimeout(timer.current); timer.current = setTimeout(() => setPeek(false), 175); };
  useEffect(() => () => clearTimeout(timer.current), []);
  useOverlayDismissal({
    document: container?.ownerDocument ?? null,
    contains: node => trigger.current?.contains(node) === true || panel.current?.contains(node) === true,
    onDismiss: reason => {
      setPeek(false);
      if (pinned && reason === 'escape') {
        menu.close();
      } else if (reason === 'escape' && panel.current?.contains(container?.ownerDocument.activeElement ?? null)) {
        ignoreFocus.current = true;
        trigger.current?.focus({ preventScroll: true });
        ignoreFocus.current = false;
      }
    },
  });
  useLayoutEffect(() => {
    const popup = panel.current;
    if (!container || !pinned || !popup) return;
    initialPickerFocus(popup).focus({ preventScroll: true });
  }, [container, pinned, panel]);

  return (
    <div className={indicator ? 'ide-status-wrap' : `agent-delivery-picker${compact ? ' compact-recipient' : ''}`}>
      <UiButton variant="ghost" size="sm" type="button" {...menu.trigger} disabled={disabled} aria-label={label} aria-expanded={open} aria-haspopup="dialog"
        aria-description={dot ? tooltip : undefined}
        className={indicator ? 'ide-status-dot-btn ' + status : dot ? 'ide-status-dot-btn' : undefined}
        data-testid={indicator ? 'ide-status-indicator' : undefined}
        data-ide-status={status}
        data-connection-picker={connectionPicker || undefined}
        data-tooltip={(indicator || dot) && (connectionHelp || open) ? undefined : tooltip}
        onPointerEnter={connectionHelp && !pinned ? show : undefined}
        onPointerLeave={connectionHelp ? hide : undefined}
        onFocus={connectionHelp && !pinned ? event => { if (!ignoreFocus.current && event.currentTarget.matches(':focus-visible')) show(); } : undefined}
        onBlur={connectionHelp ? event => { if (!panel.current?.contains(event.relatedTarget)) hide(); } : undefined}
        onClick={() => { setPeek(false); menu.trigger.onClick?.(); }}>
        {triggerContent}
      </UiButton>
      {container && createPortal(
        <div {...menu.panel} hidden={false} onToggle={undefined} popover="manual" data-modal-portal={modalOwner}
          className={`ide-picker-popover agent-delivery-popover helpra-anchored-overlay${connectionHelp ? ' ide-bridge-popover' : ''}${connectionPicker ? ' connection-picker' : ''}`}
          data-canvas-overlay="" tabIndex={-1} role="dialog" aria-label={title ?? label}
          data-testid={indicator ? 'ide-picker-popover' : 'agent-target-picker'}
          onPointerEnter={connectionHelp ? () => clearTimeout(timer.current) : undefined}
          onPointerLeave={connectionHelp ? hide : undefined}
          onFocus={connectionHelp ? () => clearTimeout(timer.current) : undefined}
          onBlur={connectionHelp ? event => { if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) hide(); } : undefined}
          onKeyDown={event => { if (event.key === 'Enter') event.stopPropagation(); }}
          onWheel={event => event.stopPropagation()}>
          <AgentPickerLayout.Provider value={{ panel, compactBinding, clearCompactBinding: () => setCompactBinding(false) }}>
            {children(menu.close)}
          </AgentPickerLayout.Provider>
        </div>, container)}
    </div>
  );
}
