import { localized } from "../localizedCopy.js";
import { systemBrowserResultSchema } from "../../contracts/system-browser.schemas.js";
import type { SystemBrowserResult } from "../../contracts/system-browser.types.js";
import { ApiError } from "../ApiError.js";
import type { DesignClient } from "../api.js";
import type { OpenProject } from "../models.js";
import type {
  SystemBrowserSource,
  SystemFileResponse,
} from "./systemBrowser.types.js";
import { createSystemReadQueue } from "./systemReadQueue.js";
import { systemPreviewUrl } from "./systemPreviewUrl.js";

function remember<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = read().catch((error: unknown) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

export function createSystemBrowserSource(
  client: DesignClient,
  project: Pick<OpenProject, "projectId" | "workingCopyId" | "contentRevision">,
  result: SystemBrowserResult,
  signal: AbortSignal,
  requestBrowser?: (
    browser:
      | { kind: "file"; path: string }
      | { kind: "preview"; previewId: string; theme: "light" | "dark" },
  ) => Promise<SystemBrowserResult>,
): SystemBrowserSource {
  if (
    result.browser.kind !== "catalog" ||
    result.projectId !== project.projectId ||
    result.workingCopyId !== project.workingCopyId ||
    result.contentRevision !== project.contentRevision
  )
    throw new ApiError(
      "invalid_response",
      localized("Каталог относится к другой версии проекта."),
    );
  const catalog = result.browser;
  const queue = createSystemReadQueue(signal);
  const files = new Map<string, Promise<SystemFileResponse>>();
  const blobs = new Map<string, Promise<Blob>>();
  const images = new Map<string, Promise<string>>();
  const previews = new Map<string, Promise<string>>();
  const objectUrls = new Set<string>();
  signal.addEventListener(
    "abort",
    () => {
      for (const url of objectUrls) URL.revokeObjectURL(url);
      objectUrls.clear();
    },
    { once: true },
  );
  async function read(
    browser:
      | { kind: "file"; path: string }
      | { kind: "preview"; previewId: string; theme: "light" | "dark" },
  ) {
    const next = await queue.run(() =>
      requestBrowser
        ? requestBrowser(browser)
        : client.operation(
            "design_get_system",
            {
              workingCopyId: project.workingCopyId,
              contentRevision: result.contentRevision,
              browser,
            },
            systemBrowserResultSchema,
            signal,
          ),
    );
    if (
      next.projectId !== result.projectId ||
      next.workingCopyId !== result.workingCopyId ||
      next.contentRevision !== result.contentRevision ||
      next.systemDigest !== result.systemDigest
    )
      throw new ApiError(
        "invalid_response",
        localized("Источник относится к другой версии дизайн-системы."),
      );
    return next.browser;
  }
  function file(path: string): Promise<SystemFileResponse> {
    return remember(files, path, async () => {
      const known = catalog.files.find((item) => item.path === path);
      if (!known)
        throw new ApiError(
          "invalid_source",
          localized("Файл отсутствует в сохранённом каталоге."),
        );
      const next = await read({ kind: "file", path });
      if (
        next.kind !== "file" ||
        next.file.path !== known.path ||
        next.file.hash !== known.hash ||
        next.file.size !== known.size ||
        next.file.mimeType !== known.mimeType ||
        next.file.text !== known.text
      )
        throw new ApiError(
          "invalid_response",
          localized("Файл не совпадает с сохранённым источником."),
        );
      const target = new URL(next.resource.url, client.origin);
      if (
        target.origin !== client.origin ||
        target.pathname !== `/api/resources/${next.resource.id}` ||
        target.username ||
        target.password ||
        target.search ||
        target.hash
      )
        throw new ApiError(
          "invalid_resource",
          localized("Сервис вернул недопустимый адрес файла."),
        );
      return next;
    });
  }
  function blob(path: string): Promise<Blob> {
    return remember(blobs, path, async () => {
      const selected = await file(path);
      const bytes = await queue.run(() =>
        client.resource(selected.resource.url, signal),
      );
      if (bytes.size !== selected.file.size)
        throw new ApiError(
          "invalid_resource",
          localized("Размер файла не совпадает с источником."),
        );
      return new Blob([bytes], { type: selected.file.mimeType });
    });
  }
  return {
    catalog,
    systemDigest: result.systemDigest,
    contentRevision: result.contentRevision,
    signal,
    file,
    blob,
    image(path) {
      return remember(images, path, async () => {
        const known = catalog.files.find((item) => item.path === path);
        if (!known?.mimeType.startsWith("image/"))
          throw new ApiError("invalid_source", localized("У файла нет изображения."));
        const bytes = await blob(path);
        signal.throwIfAborted();
        const url = URL.createObjectURL(bytes);
        objectUrls.add(url);
        return url;
      });
    },
    preview(preview, theme) {
      const load = async () => {
        if (
          !catalog.previews.some(
            (item) => item.id === preview.id && item.path === preview.path,
          )
        )
          throw new ApiError(
            "invalid_preview",
            localized("Превью отсутствует в сохранённом каталоге."),
          );
        const next = await read({
          kind: "preview",
          previewId: preview.id,
          theme,
        });
        if (
          next.kind !== "preview" ||
          next.preview.id !== preview.id ||
          next.preview.path !== preview.path ||
          next.preview.theme !== theme ||
          next.preview.width !== preview.width ||
          next.preview.height !== preview.height
        )
          throw new ApiError(
            "invalid_response",
            localized("Превью не совпадает с сохранённым источником."),
          );
        return systemPreviewUrl(
          next.preview.url,
          preview,
          theme,
          client.identity,
        );
      };
      return client.identity?.mode === "external" ? load() : remember(previews, `${preview.id}\0${theme}`, load);
    },
  };
}
