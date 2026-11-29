import { localized } from "./localizedCopy.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { sourceExportResultSchema } from "../contracts/source-export.schemas.js";
import { DesignClient, errorMessage } from "./api.js";
import { exportResultSchema, type OpenProject } from "./models.js";
import { Button, Notice } from "./primitives.js";
import { publicSandbox } from "./publicSandbox.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 6;

function triggerDownload(url: string, filename: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.referrerPolicy = "no-referrer";
  link.click();
}

function placeMenu(trigger: HTMLElement, panel: HTMLElement) {
  const anchor = trigger.getBoundingClientRect();
  const { width, height } = panel.getBoundingClientRect();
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
  const { t } = useWorkbenchLanguage();
  const panelRef = useRef<HTMLDivElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => () => controller.current?.abort(), []);

  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    const place = () => placeMenu(trigger, element);
    const observer = new ResizeObserver(place);
    observer.observe(element);
    observer.observe(trigger);
    place();
    element.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });

    const onOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !element.contains(target) && !trigger.contains(target)) {
        onClose();
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onEscape, true);
    window.addEventListener("resize", place);
    window.addEventListener("blur", onClose);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("blur", onClose);
    };
  }, [trigger, onClose]);

  async function downloadArtboardExport(
    exported: ReturnType<typeof exportResultSchema.parse>,
    signal: AbortSignal,
    fallbackName: string,
  ) {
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
    if (ticket.state !== "ready") throw new Error(localized("Файл ещё не готов к скачиванию."));
    triggerDownload(client.sourceExportUrl(ticket.download.url), exported.files[0]?.name ?? fallbackName);
  }

  async function runArtboardExport(format: "png" | "html", scale?: 1 | 2) {
    if (busy) return;
    setBusy(true);
    setError("");
    const abort = new AbortController();
    controller.current?.abort();
    controller.current = abort;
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
      onClose();
    } catch (reason) {
      if (!abort.signal.aborted) setError(errorMessage(reason));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return createPortal(
    <div
      ref={panelRef}
      className="frame-export-popover"
      role="menu"
      aria-label={t("exportFrame")}
      data-testid="frame-export-menu"
      data-canvas-overlay=""
      aria-busy={busy || undefined}
    >
      <Button
        variant="ghost"
        icon="download"
        role="menuitem"
        disabled={busy}
        onClick={() => void runArtboardExport("png", 1)}
      >
        {t("exportPng1x")}
      </Button>
      <Button
        variant="ghost"
        icon="download"
        role="menuitem"
        disabled={busy}
        onClick={() => void runArtboardExport("png", 2)}
      >
        {t("exportPng2x")}
      </Button>
      {!publicSandbox && <Button
        variant="ghost"
        icon="code"
        role="menuitem"
        disabled={busy}
        onClick={() => void runArtboardExport("html")}
      >
        {t("exportFrameHtml")}
      </Button>}
      {error && <Notice error>{error}</Notice>}
    </div>,
    document.body,
  );
}
