import { localized } from "./localizedCopy.js";
import type { Artboard } from "../contracts/project.js";
import type { RenderRecord } from "../contracts/render.js";
import type { DesignClient } from "./api.js";
import type { OpenProject } from "./models.js";
import { publicSandbox } from "./publicSandbox.js";
import { sandboxPreviewUrl } from "../sandbox/previewLocation.js";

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
      if (record.previewUrl !== sandboxPreviewUrl(location.href, artboard, record)) {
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
    if (
      !identity ||
      url.origin === "null" ||
      url.origin !== identity.previewOrigin ||
      url.origin === client.origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== expectedPath
    )
      throw new Error(
        localized("Предпросмотр не соответствует адресу и рамке этого сервиса."),
      );
  }
  return record;
}
