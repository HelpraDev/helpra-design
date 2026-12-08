import { z } from "zod";
import type { DesignSystemOverview } from "../contracts/design-system-lifecycle.js";
import { systemBrowserInputSchema } from "../contracts/system-browser.schemas.js";
import type { SystemBrowserResult } from "../contracts/system-browser.types.js";
import { currentLanguage } from "../ui/workbenchI18n.js";
import tokensCss from "virtual:helpra-design/editor-tokens";
import overviewEn from "./overview.en.md?raw";
import overviewRu from "./overview.ru.md?raw";
import { manifest, projectId, systemId, workingCopyId } from "./project.js";
import { missingSandboxItem } from "./SandboxState.js";

const tokensPath = "design-system/tokens.css";
const scope = { projectId, workingCopyId };
const browseInput = systemBrowserInputSchema.pick({ browser: true }).extend({ systemId: z.literal(systemId) });
const resource = { id: "editor-tokens", url: "/api/resources/editor-tokens" };
const publicManifest = { name: manifest.name };
const encoder = new TextEncoder();
const encoded = encoder.encode(tokensCss);

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "sha256:" + Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

let catalogDigests: Promise<[string, string, string]> | undefined;
const catalogHashes = () => catalogDigests ??= Promise.all([
  digest(encoder.encode(JSON.stringify([publicManifest, tokensCss, overviewEn, overviewRu]))),
  digest(encoder.encode(JSON.stringify(publicManifest))),
  digest(encoded),
]);

export async function browseSystem(raw: unknown): Promise<SystemBrowserResult> {
  const { browser } = browseInput.parse(raw);
  const [systemDigest, manifestHash, tokenHash] = await catalogHashes();
  const base = { ...scope, contentRevision: systemDigest, systemDigest };
  const file = { path: tokensPath, hash: tokenHash, size: encoded.length, mimeType: "text/css", text: true };
  if (browser.kind === "catalog") {
    return { ...base, browser: {
      kind: "catalog", files: [file], tokens: null, previews: [],
      manifest: { data: publicManifest, path: manifest.designSystem, hash: manifestHash },
    } };
  }
  if (browser.kind === "file" && browser.path === tokensPath) {
    return { ...base, browser: { kind: "file", file, text: tokensCss, resource } };
  }
  return missingSandboxItem();
}

export function sandboxResource(path: string): Blob {
  if (path !== resource.url) return missingSandboxItem();
  return new Blob([encoded], { type: "text/css" });
}

export async function systemOverview(): Promise<DesignSystemOverview> {
  const markdown = currentLanguage() === "ru" ? overviewRu : overviewEn;
  const bytes = encoder.encode(markdown);
  const [contentRevision] = await catalogHashes();
  return {
    contentRevision,
    docs: [{
      docPath: "README.md", category: "overview", title: "Helpra Design", summary: "",
      byteLength: bytes.length, sha256: await digest(bytes), order: 0, isDefaultOverview: true,
      markdown, headings: markdown.split("\n").flatMap((line, index) => {
        const heading = /^(#{1,6}) (.+)$/.exec(line);
        return heading?.[1] && heading[2] ? [{ title: heading[2], level: heading[1].length, line: index + 1 }] : [];
      }),
    }],
  };
}
