import { localized } from "../localizedCopy.js";
import type { ServiceIdentity } from "../../contracts/service.types.js";
import type { SystemBrowserPreview } from "../../contracts/system-browser.types.js";
import { validateOrigin } from "../../contracts/origins.js";
import { ApiError } from "../ApiError.js";

export function systemPreviewUrl(
  url: string,
  preview: SystemBrowserPreview,
  theme: "light" | "dark",
  identity: ServiceIdentity | null,
): string {
  try {
    if (!identity) throw new Error("Missing session");
    validateOrigin(identity.previewOrigin, identity.mode, identity.mode === 'remote');
    const target = new URL(url);
    const match = target.pathname.match(
      /^\/system-previews\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i,
    );
    const path = `/system-previews/${match?.[1]}/${theme}/${preview.id.split("/").map(encodeURIComponent).join("/")}`;
    if (
      !match ||
      target.origin !== identity.previewOrigin ||
      target.username ||
      target.password ||
      target.search ||
      target.hash ||
      target.pathname !== path
    )
      throw new Error("Invalid preview identity");
    return target.href;
  } catch {
    throw new ApiError(
      "invalid_preview",
      localized("Сервис вернул недопустимый адрес превью."),
    );
  }
}
