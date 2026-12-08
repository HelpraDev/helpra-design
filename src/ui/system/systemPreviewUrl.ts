import { localized } from "../localizedCopy.js";
import type { ServiceIdentity } from "../../contracts/service.types.js";
import type { SystemBrowserPreview } from "../../contracts/system-browser.types.js";
import { validateOrigin } from "../../contracts/origins.js";
import { ApiError } from "../ApiError.js";
import { publicSandbox } from "../publicSandbox.js";
import { scopedPreviewMember } from "../../contracts/external-access.js";

export function systemPreviewUrl(
  url: string,
  preview: SystemBrowserPreview,
  theme: "light" | "dark",
  identity: ServiceIdentity | null,
): string {
  try {
    if (publicSandbox || !identity) throw new Error("Missing session");
    validateOrigin(identity.previewOrigin, identity.mode, identity.mode === 'remote');
    const target = new URL(url);
    const member = identity.mode === "external" ? scopedPreviewMember(target.pathname) : target.pathname;
    const match = member?.match(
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
      member !== path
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
