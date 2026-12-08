import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useCanvasSurface } from './external/canvas-surface.js';

const nestedPopovers = new Map<HTMLElement, HTMLElement>();
export function openNativePopover(): HTMLElement | null {
  return Object.hasOwn(HTMLElement.prototype, "popover")
    ? document.querySelector<HTMLElement>(":popover-open:not([inert], [role='tooltip'], [data-annotation-actions-popover])")
    : null;
}

export function ownsNestedPopover(owner: HTMLElement, node?: Node): boolean {
  for (const [trigger, panel] of nestedPopovers) {
    if (owner.contains(trigger) && (!node || panel.contains(node))) return true;
  }
  return false;
}

/** Native light-dismiss menus, with a small local fallback for older browsers. */
export function usePopover(preferNative = true, { initiallyOpen = false, restoreFocus, nested = false }: {
  initiallyOpen?: boolean;
  restoreFocus?: () => HTMLElement | null;
  nested?: boolean;
} = {}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(initiallyOpen);
  const { visible } = useCanvasSurface();
  const native = !initiallyOpen && preferNative && Object.hasOwn(HTMLElement.prototype, "popover");
  const close = useCallback(() => {
    if (native) panel.current?.hidePopover();
    setOpen(false);
    (restoreFocus?.() ?? trigger.current)?.focus({ preventScroll: true });
  }, [native, restoreFocus]);
  useLayoutEffect(() => {
    if (!visible && open) {
      if (native) panel.current?.hidePopover();
      setOpen(false);
    }
  }, [visible, open, native]);
  useLayoutEffect(() => {
    if (!nested || !open) return;
    const anchor = trigger.current;
    const popup = panel.current;
    if (!anchor || !popup) return;
    nestedPopovers.set(anchor, popup);
    return () => { nestedPopovers.delete(anchor); };
  }, [nested, open]);
  useEffect(() => {
    if (native || !open) return;
    function pointer(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !panel.current?.contains(event.target) &&
        !trigger.current?.contains(event.target)
      )
        setOpen(false);
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (nested) event.stopPropagation();
        close();
      }
    }
    // A parent overlay can stop bubbling before the event reaches the document.
    document.addEventListener("pointerdown", pointer, nested);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", pointer, nested);
      document.removeEventListener("keydown", key, true);
    };
  }, [native, nested, open, close]);
  return {
    close,
    trigger: {
      ref: trigger,
      popoverTarget: native ? id : undefined,
      "aria-expanded": open,
      "aria-controls": id,
      onClick: native ? undefined : () => setOpen((value) => !value),
    },
    panel: {
      ref: panel,
      id,
      popover: native ? ("auto" as const) : undefined,
      hidden: !native && !open,
      onToggle: () => setOpen(panel.current?.matches(":popover-open") ?? false),
    },
  };
}
