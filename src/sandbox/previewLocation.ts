import type { Artboard } from "../contracts/project.js";
import type { RenderRecord } from "../contracts/render.js";
import type { Language } from "../ui/workbenchI18n.js";
import { adminScreenFromSource } from "./admin/screens.js";

export const sandboxTourViewport = { width: 1440, height: 900 } as const;

export const sandboxArtboardSources = {
  landing: "src/screens/landing.html",
  home: "src/screens/home.html",
  system: "src/screens/design-system.html",
  sketch: "src/screens/sketch.html",
} as const;

export function sandboxArtboardView(artboard: Artboard): "landing" | "home" | "system" | "sketch" | "admin" | "empty" {
  const { path } = artboard.entrypoint;
  if (path === sandboxArtboardSources.landing) return "landing";
  if (path === sandboxArtboardSources.home) return "home";
  if (path === sandboxArtboardSources.system) return "system";
  if (path === sandboxArtboardSources.sketch) return "sketch";
  if (adminScreenFromSource(path)) return "admin";
  return "empty";
}

export function sandboxPreviewUrl(
  editorUrl: string,
  artboard: Artboard,
  record: Pick<RenderRecord, "renderId" | "channelId" | "scenario">,
  language: Language,
): string {
  const view = sandboxArtboardView(artboard);
  const url = new URL(view === "landing" ? "./landing.html" : "./preview.html", editorUrl);
  const background = artboard.background;
  const screen = view === "admin" && adminScreenFromSource(artboard.entrypoint.path);
  url.search = new URLSearchParams({
    view,
    theme: artboard.theme,
    lang: language,
    render: record.renderId,
    channel: record.channelId,
    scenario: record.scenario,
    ...(screen ? { screen } : {}),
    ...(view === "empty" && background && background.kind !== "theme_default"
      ? { background: background.kind === "solid" ? background.color : background.token } : {}),
  }).toString();
  return url.href;
}
