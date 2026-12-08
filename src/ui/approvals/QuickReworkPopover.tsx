import { useCanvasSurface } from '../external/canvas-surface.js';
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { DesignClient } from "../api.js";
import type { DeliveryIntent } from "../commentDeliveryFailures.js";
import { ownsNestedPopover } from "../usePopover.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { ApprovalNoteComposer } from "./ApprovalNoteComposer.js";

export function QuickReworkPopover({ anchor, open, client, workingCopyId, busy, error, onSave, onClose }: {
  anchor: HTMLButtonElement;
  open: boolean;
  client?: DesignClient;
  workingCopyId?: string;
  busy: boolean;
  error: string;
  onSave: (text: string, attachmentIds?: readonly string[], intent?: DeliveryIntent) => Promise<boolean>;
  onClose: () => void;
}) {
  const { portal } = useCanvasSurface();
  const { t } = useWorkbenchLanguage();
  const popover = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = popover.current;
    if (!element || !open) return;
    const position = () => {
      if (!anchor.isConnected) return;
      const button = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = element;
      element.style.left = `${Math.max(8, Math.min(button.right - width, innerWidth - width - 8))}px`;
      const y = button.bottom + height + 14 > innerHeight ? button.top - height - 6 : button.bottom + 6;
      element.style.top = `${Math.max(8, y)}px`;
    };
    position();
    element.querySelector("textarea")?.focus({ preventScroll: true });
    const resize = new ResizeObserver(position);
    resize.observe(element);
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || anchor.contains(event.target) || element.contains(event.target)
        || ownsNestedPopover(element, event.target) || event.target.closest(".home-lang-switch")) return;
      onClose();
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || ownsNestedPopover(element)) return;
      if (event.target instanceof Node && element.contains(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", cancel, true);
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", dismiss, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("keydown", cancel, true);
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", dismiss, true);
    };
  }, [anchor, onClose, open]);

  return createPortal(
    <div ref={popover} hidden={!open} inert={!open} role="group" aria-label={t("whatToChange")}
      className="approval-quick-rework-popover" data-testid="approval-quick-rework-popover" data-canvas-overlay>
      <ApprovalNoteComposer client={client} workingCopyId={workingCopyId} rework initialText=""
        busy={busy} onSave={onSave} onClose={onClose} />
      {error && <p className="approvals-error" role="alert">{error}</p>}
    </div>, portal ?? document.body,
  );
}
