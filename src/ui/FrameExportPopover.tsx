import { handleContextMenuNavigation, useOverlayDismissal } from "@helpra/ui/primitives";
import { useCanvasSurface } from './external/canvas-surface.js';
import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { sourceExportResultSchema } from "../contracts/source-export.schemas.js";
import { DesignClient, errorMessage } from "./api.js";
import { exportResultSchema, type OpenProject } from "./models.js";
import { Button, Notice } from "./primitives.js";
import { publicSandbox } from "./publicSandbox.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { downloadPreparedDesignExport } from "./designExportDownload.js";
import { observeOverlayPlacement, overlayPortal } from "./useAnchoredOverlay.js";

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 6;

function placeMenu(trigger: HTMLElement, panel: HTMLElement) {
  const anchor = trigger.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = panel;
  const { clientWidth, clientHeight } = document.documentElement;
  const bottom = clientHeight - VIEWPORT_MARGIN;
  const below = anchor.bottom + ANCHOR_GAP;
  const above = anchor.top - ANCHOR_GAP - height;
  const y = below + height > bottom && above >= VIEWPORT_MARGIN ? above : below;
  panel.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(anchor.right - width, clientWidth - width - VIEWPORT_MARGIN))}px`;
  panel.style.top = `${Math.max(VIEWPORT_MARGIN, Math.min(y, bottom - height))}px`;
}

interface Props {
  client: DesignClient;
  project: OpenProject;
  artboardId: string;
  trigger: HTMLButtonElement;
  onClose: () => void;
}

export function FrameExportPopover({
  client,
  project,
  artboardId,
  trigger,
  onClose,
}: Props) {
  const { portal, visible } = useCanvasSurface();
  const { t } = useWorkbenchLanguage();
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    const panel = panelRef.current;
    if (panel?.isConnected && panel.matches(":popover-open")) panel.hidePopover();
    onClose();
  }, [onClose]);
  const controller = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const container = visible ? overlayPortal(trigger, portal) : null;
  const modalOwner = trigger.closest("[data-modal-id]")?.getAttribute("data-modal-id") ?? undefined;

  function closeAndFocus() {
    close();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  useOverlayDismissal({
    document: container?.ownerDocument ?? null,
    contains: target => trigger.contains(target) || Boolean(panelRef.current?.contains(target)),
    onDismiss: reason => { if (reason === "escape") closeAndFocus(); else close(); },
  });
  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!container || !element) return;
    if (!element.matches(":popover-open")) element.showPopover?.();
    const stopPlacement = observeOverlayPlacement(trigger, element, () => placeMenu(trigger, element));
    element.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    return stopPlacement;
  }, [container, trigger]);
  useLayoutEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    const window = container?.ownerDocument.defaultView;
    window?.addEventListener("blur", close);
    return () => window?.removeEventListener("blur", close);
  }, [container, close]);

  async function downloadArtboardExport(
    exported: ReturnType<typeof exportResultSchema.parse>,
    signal: AbortSignal,
    fallbackName: string,
  ) {
    signal.throwIfAborted();
    if (publicSandbox) {
      const file = exported.files[0];
      if (file) await client.download(file.resource.url, file.name);
      return;
    }
    const ticket = await client.operation(
      "design_get_source_export",
      { workingCopyId: project.workingCopyId, exportId: exported.id },
      sourceExportResultSchema,
      signal,
    );
    signal.throwIfAborted();
    if (ticket.state !== "ready") throw new Error(localized("Файл ещё не готов к скачиванию."));
    downloadPreparedDesignExport(client, ticket.download.url, exported.files[0]?.name ?? fallbackName);
  }

  async function runArtboardExport(initiator: HTMLButtonElement, format: "png" | "html", scale?: 1 | 2) {
    if (controller.current) return;
    setBusy(true);
    setError("");
    const abort = new AbortController();
    controller.current = abort;
    initiator.focus({ preventScroll: true });
    try {
      const exported = await client.operation(
        "design_export",
        {
          workingCopyId: project.workingCopyId,
          contentRevision: project.contentRevision,
          format,
          scope: { kind: "artboards", ids: [artboardId] },
          ...(scale ? { scale } : {}),
        },
        exportResultSchema,
        abort.signal,
      );
      await downloadArtboardExport(
        exported,
        abort.signal,
        format === "html" ? `${artboardId}-html.zip` : `${artboardId}.png`,
      );
      if (!abort.signal.aborted) closeAndFocus();
    } catch (reason) {
      if (!abort.signal.aborted) {
        setError(errorMessage(reason));
        if (panelRef.current?.contains(initiator)) initiator.focus({ preventScroll: true });
      }
    } finally {
      controller.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return container && createPortal(
    <div
      ref={panelRef}
      popover="manual"
      className="frame-export-popover"
      role="menu"
      aria-label={t("exportFrame")}
      data-testid="frame-export-menu"
      data-canvas-overlay=""
      data-modal-portal={modalOwner}
      data-helpra-floating-menu="true"
      aria-busy={busy || undefined}
      onKeyDown={event => {
        if (event.key === "Tab") closeAndFocus();
        else handleContextMenuNavigation(event);
      }}
    >
      <Button
        variant="ghost"
        icon="download"
        role="menuitem"
        tabIndex={-1}
        aria-disabled={busy || undefined}
        onClick={event => void runArtboardExport(event.currentTarget, "png", 1)}
      >
        {t("exportPng1x")}
      </Button>
      <Button
        variant="ghost"
        icon="download"
        role="menuitem"
        tabIndex={-1}
        aria-disabled={busy || undefined}
        onClick={event => void runArtboardExport(event.currentTarget, "png", 2)}
      >
        {t("exportPng2x")}
      </Button>
      {!publicSandbox && <Button
        variant="ghost"
        icon="code"
        role="menuitem"
        tabIndex={-1}
        aria-disabled={busy || undefined}
        onClick={event => void runArtboardExport(event.currentTarget, "html")}
      >
        {t("exportFrameHtml")}
      </Button>}
      {error && <Notice error>{error}</Notice>}
    </div>,
    container,
  );
}
