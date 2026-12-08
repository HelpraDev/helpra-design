import { localized } from "./localizedCopy.js";
import type { Artboard } from "../contracts/project.js";
import type { RenderRecord } from "../contracts/render.js";
import type { DesignClient } from "./api.js";
import type { OpenProject } from "./models.js";
import { publicSandbox } from "./publicSandbox.js";
import { sandboxPreviewUrl } from "../sandbox/previewLocation.js";
import { scopedPreviewMember } from "../contracts/external-access.js";
import { relativePathSchema } from "../contracts/common.js";

/** A validated transport record must belong to exactly the requested frame. */
export function validatePreviewRecord(
  client: DesignClient,
  project: OpenProject,
  artboard: Artboard,
  revision: string,
  record: RenderRecord,
): RenderRecord {
  if (
    record.projectId !== project.projectId ||
    record.workingCopyId !== project.workingCopyId ||
    record.artboardId !== artboard.id ||
    record.contentRevision !== revision ||
    record.theme !== artboard.theme ||
    record.scenario !== artboard.scenario.id ||
    record.viewport.width !== artboard.viewport.width ||
    record.viewport.height !== artboard.viewport.height
  )
    throw new Error(localized("Предпросмотр относится к другой ревизии или рамке."));
  if (record.previewUrl) {
    if (publicSandbox) {
      const language = new URL(record.previewUrl).searchParams.get("lang");
      if ((language !== "en" && language !== "ru") ||
        record.previewUrl !== sandboxPreviewUrl(location.href, artboard, record, language)) {
        throw new Error("The sandbox preview does not match this artboard.");
      }
      return record;
    }
    const url = new URL(record.previewUrl);
    const identity = client.identity;
    const entry =
      artboard.entrypoint.kind === "html"
        ? artboard.entrypoint.path
        : "index.html";
    const expectedPath = new URL(
      `/renders/${encodeURIComponent(record.renderId)}/${entry}`,
      client.origin,
    ).pathname;
    const base = `/renders/${encodeURIComponent(record.renderId)}/`;
    const member = identity?.mode === "external" ? scopedPreviewMember(url.pathname) : undefined;
    const scopedEntry = member?.startsWith(base) ? decodeURIComponent(member.slice(base.length)) : "";
    const pathMatches = identity?.mode === "external"
      ? relativePathSchema.safeParse(scopedEntry).success && /\.html?$/i.test(scopedEntry)
      : url.pathname === expectedPath;
    if (
      !identity ||
      url.origin === "null" ||
      url.origin !== identity.previewOrigin ||
      url.origin === client.origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !pathMatches
    )
      throw new Error(
        localized("Предпросмотр не соответствует адресу и рамке этого сервиса."),
      );
  }
  return record;
}

export function isPreviewFailureDiagnostic(diagnostic: {
  code: string;
  severity: "warning" | "error";
}): boolean {
  return (
    diagnostic.severity === "error" ||
    diagnostic.code === "preview_script_error" ||
    /(?:^|_)(?:script_error|runtime_error|unhandled_rejection|render_error|load_error|failed)$/.test(
      diagnostic.code,
    )
  );
}

export function isPreviewNoticeDiagnostic(code: string): boolean {
  // Incomplete capture readiness does not prevent using the live preview.
  return code !== "preview_readiness_incomplete";
}
