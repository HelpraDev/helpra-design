import { browserUuid } from '../shared/browser-uuid.js';
import { localized } from "./localizedCopy.js";
import { useEffect, useRef, useState } from "react";
import type { Artboard } from "../contracts/project.js";
import { sourceExportResultSchema } from "../contracts/source-export.schemas.js";
import type { SourceExportResult } from "../contracts/source-export.types.js";
import { ApiError } from "./ApiError.js";
import { DesignClient, errorMessage } from "./api.js";
import { exportResultSchema, type OpenProject } from "./models.js";
import { Button, Notice } from "./primitives.js";
import { usePopover } from "./usePopover.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { hasProjectPermission } from "./external/useProjectAccess.js";
import { downloadPreparedDesignExport } from "./designExportDownload.js";

function pause(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, 1000);
    signal.addEventListener("abort", aborted, { once: true });
  });
}

interface Props {
  client: DesignClient;
  project: OpenProject;
  pageId: string;
  artboard?: Artboard;
}

export function ExportMenu({ client, project, pageId, artboard }: Props) {
  const { t } = useWorkbenchLanguage();
  const menu = usePopover();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  async function downloadLegacyExport(
    exported: ReturnType<typeof exportResultSchema.parse>,
    signal: AbortSignal,
  ) {
    const ticket = await client.operation(
      "design_get_source_export",
      { workingCopyId: project.workingCopyId, exportId: exported.id },
      sourceExportResultSchema,
      signal,
    );
    if (ticket.state !== "ready")
      throw new Error(localized("Файл ещё не готов к скачиванию."));
    downloadPreparedDesignExport(client, ticket.download.url, exported.files[0]?.name ?? "export");
  }

  async function runPngExport(scopeKind: "page" | "artboard") {
    if (busy) return;
    setBusy(true);
    setError("");
    const abort = new AbortController();
    controller.current?.abort();
    controller.current = abort;
    try {
      const scope =
        scopeKind === "artboard" && artboard
          ? { kind: "artboards" as const, ids: [artboard.id] }
          : pageId
            ? { kind: "page" as const, ids: [pageId] }
            : artboard
              ? { kind: "artboards" as const, ids: [artboard.id] }
              : { kind: "project" as const };
      const exported = await client.operation(
        "design_export",
        {
          workingCopyId: project.workingCopyId,
          contentRevision: project.contentRevision,
          format: "png",
          scope,
          scale: 2,
        },
        exportResultSchema,
        abort.signal,
      );
      await downloadLegacyExport(exported, abort.signal);
      menu.close();
    } catch (reason) {
      if (!abort.signal.aborted) setError(errorMessage(reason));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  const external = client.identity?.mode === "external";
  const canExportFullSource = client.can("design_prepare_source_export");
  const canExportCurrentSource = external && hasProjectPermission(client, "canvas.edit");

  async function downloadCurrentSource(signal: AbortSignal) {
    const exported = await client.operation("design_export", {
      workingCopyId: project.workingCopyId,
      contentRevision: project.contentRevision,
      format: "source",
      scope: { kind: "project" },
      scale: 1,
    }, exportResultSchema, signal);
    await downloadLegacyExport(exported, signal);
    menu.close();
  }

  async function runSourceExport() {
    if (busy) return;
    setBusy(true);
    setError("");
    const abort = new AbortController();
    controller.current?.abort();
    controller.current = abort;
    try {
      if (canExportCurrentSource && !canExportFullSource) return await downloadCurrentSource(abort.signal);
      const identity = {
        workingCopyId: project.workingCopyId,
        contentRevision: project.contentRevision,
        requestId: `source-${browserUuid()}`,
      };
      let job: SourceExportResult;
      try {
        job = await client.operation(
          "design_prepare_source_export",
          identity,
          sourceExportResultSchema,
          abort.signal,
        );
      } catch (reason) {
        if (
          client.identity?.mode !== "local" ||
          !(reason instanceof ApiError) ||
          reason.code !== "export_not_configured"
        )
          throw reason;
        await downloadCurrentSource(abort.signal);
        return;
      }
      const deadline = Date.now() + 600_000;
      while (job.state === "preparing") {
        if (Date.now() >= deadline)
          throw new Error(localized("Подготовка заняла слишком много времени. Повторите запрос."));
        await pause(abort.signal);
        job = await client.operation(
          "design_get_source_export",
          { workingCopyId: project.workingCopyId, exportId: job.exportId },
          sourceExportResultSchema,
          abort.signal,
        );
      }
      if (job.state === "failed")
        throw new Error(localized("Не удалось подготовить архив (%1).", job.errorCode));
      downloadPreparedDesignExport(client, job.download.url, "project-source.zip");
      menu.close();
    } catch (reason) {
      if (!abort.signal.aborted) setError(errorMessage(reason));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  const canExport = client.can("design_export");
  return (
    <div className="export-menu-control">
      <Button
        {...menu.trigger}
        icon="download"
        aria-label={t("exportLabel")}
        disabled={!canExport}
      >
        <span>{busy ? t("exporting") : t("exportLabel")}</span>
      </Button>
      <div
        {...menu.panel}
        className="popover-panel export-menu"
        aria-label={t("exportLabel")}
      >
        <Button
          variant="ghost"
          icon="download"
          disabled={busy || (!pageId && !artboard)}
          onClick={() => void runPngExport("page")}
        >
          {t("exportPagePng")}
        </Button>
        {artboard && (
          <Button
            variant="ghost"
            icon="download"
            disabled={busy}
            onClick={() => void runPngExport("artboard")}
          >
            {t("exportArtboardPng")}
          </Button>
        )}
        {(!external || canExportCurrentSource || canExportFullSource) && <Button
          variant="ghost"
          icon="code"
          disabled={busy}
          onClick={() => void runSourceExport()}
        >
          {t("exportSourceZip")}
        </Button>}
        {error && <Notice error>{error}</Notice>}
      </div>
    </div>
  );
}
