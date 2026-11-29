import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { DesignClient } from "../api.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { ApprovalNoteComposer } from "./ApprovalNoteComposer.js";

export function QuickReworkPopover({ anchor, client, workingCopyId, busy, error, onSave, onClose }: {
  anchor: HTMLButtonElement;
  client?: DesignClient;
  workingCopyId?: string;
  busy: boolean;
  error: string;
  onSave: (text: string, attachmentIds?: readonly string[]) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const popover = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = popover.current;
    if (!element) return;
    const position = () => {
      if (!anchor.isConnected) return;
      const button = anchor.getBoundingClientRect();
      const { width, height } = element.getBoundingClientRect();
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
        || event.target.closest(".home-lang-switch")) return;
      onClose();
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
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
  }, [anchor, onClose]);

  return createPortal(
    <div ref={popover} role="group" aria-label={t("whatToChange")}
      className="approval-quick-rework-popover" data-testid="approval-quick-rework-popover" data-canvas-overlay>
      <ApprovalNoteComposer client={client} workingCopyId={workingCopyId} rework initialText=""
        busy={busy} onSave={onSave} onClose={onClose} />
      {error && <p className="approvals-error" role="alert">{error}</p>}
    </div>, document.body,
  );
}
