import { useCallback, useEffect, useId, useRef, useState } from "react";

/** Native light-dismiss menus, with a small local fallback for older browsers. */
export function usePopover(preferNative = true, { initiallyOpen = false, restoreFocus }: {
  initiallyOpen?: boolean;
  restoreFocus?: () => HTMLElement | null;
} = {}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(initiallyOpen);
  const native = !initiallyOpen && preferNative && Object.hasOwn(HTMLElement.prototype, "popover");
  const close = useCallback(() => {
    if (native) panel.current?.hidePopover();
    else setOpen(false);
    (restoreFocus?.() ?? trigger.current)?.focus({ preventScroll: true });
  }, [native, restoreFocus]);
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
        close();
      }
    }
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      document.removeEventListener("keydown", key, true);
    };
  }, [native, open, close]);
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
