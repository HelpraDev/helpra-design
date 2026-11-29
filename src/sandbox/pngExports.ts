import type { Artboard } from "../contracts/project.js";
import { exportInputSchema, type ExportResult } from "../contracts/render.js";
import { ApiError } from "../ui/ApiError.js";
import { localized } from "../ui/localizedCopy.js";
import { backgroundCss, withArtboardColors } from "../ui/artboardBackground.js";
import { sandboxArtboardView, sandboxTourViewport } from "./previewLocation.js";
import { missingSandboxItem, type SandboxState } from "./SandboxState.js";

async function png(artboard: Artboard, scale: number): Promise<Blob> {
  const view = sandboxArtboardView(artboard);
  if (view !== "empty" && (artboard.viewport.width !== sandboxTourViewport.width || artboard.viewport.height !== sandboxTourViewport.height)) {
    throw new ApiError("invalid_input", localized("PNG демо-макета доступен в исходном размере %1 × %2.", sandboxTourViewport.width, sandboxTourViewport.height));
  }
  const canvas = document.createElement("canvas");
  canvas.width = artboard.viewport.width * scale;
  canvas.height = artboard.viewport.height * scale;
  if (canvas.width * canvas.height > 32 * 1024 ** 2) {
    throw new ApiError("invalid_input", localized("Не удалось экспортировать PNG"));
  }
  const context = canvas.getContext("2d");
  if (!context) throw new ApiError("service_unavailable", localized("Не удалось экспортировать PNG"));
  if (view !== "empty") {
    const image = new Image();
    const theme = artboard.theme === "light" ? "light" : "dark";
    image.src = new URL(`./artboard-png/${view}-${theme}.png`, location.href).href;
    await image.decode();
    if (image.naturalWidth !== 2 * sandboxTourViewport.width || image.naturalHeight !== 2 * sandboxTourViewport.height) {
      throw new ApiError("invalid_input", localized("Не удалось экспортировать PNG"));
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  } else {
    context.fillStyle = withArtboardColors(artboard.theme, resolve => resolve(backgroundCss(artboard.background)));
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new ApiError("service_unavailable", localized("Не удалось экспортировать PNG")));
  }, "image/png"));
}

export class SandboxPngExports {
  private readonly files = new Map<string, Blob>();

  constructor(private readonly state: SandboxState) {}

  async prepare(raw: unknown, signal?: AbortSignal): Promise<ExportResult> {
    const input = exportInputSchema.parse(raw);
    const artboardId = input.scope.ids?.[0];
    if (input.format !== "png" || input.scope.kind !== "artboards" || input.scope.ids?.length !== 1 || !artboardId) {
      throw new ApiError("operation_forbidden", localized("Не удалось экспортировать PNG"));
    }
    this.state.checkRevision(input.contentRevision);
    const contentRevision = this.state.contentRevision;
    const artboard = this.state.board(artboardId);
    const scale = input.scale ?? 1;
    const bytes = await png(artboard, scale);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await bytes.arrayBuffer()));
    signal?.throwIfAborted();
    const sha256 = "sha256:" + Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
    const id = "sandbox-png-" + crypto.randomUUID();
    const name = (artboard.name.replace(/[\\/:*?"<>|]/g, "-") || artboardId) + (scale === 1 ? "" : "@" + scale + "x") + ".png";
    const oldest = this.files.keys().next().value;
    if (this.files.size >= 4 && oldest) this.files.delete(oldest);
    this.files.set(id, bytes);
    return { id, format: "png", contentRevision, mapping: [], warnings: [],
      files: [{ name, artboardId, mimeType: "image/png", sha256, resource: { id, url: id } }] };
  }

  download(id: string, name: string): void {
    const bytes = this.files.get(id) ?? missingSandboxItem();
    this.files.delete(id);
    const url = URL.createObjectURL(bytes);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
