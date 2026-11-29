import type { UiState } from '../contracts/ui-session.js';
import type { NavigationSelection } from "../contracts/context-navigation.types.js";
import type { Topology } from "./models.js";
import { layoutCanvas } from "./scene.js";

export interface CanvasNavigationIntent {
  canvasId: string;
  pageId?: string;
  targetArtboardId?: string;
}

export interface FlyToRequest {
  artboardId: string | null;
  serial: number;
  instant?: boolean;
  pin?: { x: number; y: number };
}

export function resolveCanvasNavigation(
  topology: Topology,
  intent: CanvasNavigationIntent,
): NavigationSelection {
  const explicit = topology.artboards.find(({ value }) => value.id === intent.targetArtboardId)?.value;
  const requestedPage = topology.pages.find(({ value }) => value.id === intent.pageId)?.value;
  const canvasId = requestedPage?.canvasId ?? intent.canvasId;
  if (intent.pageId && !requestedPage && !explicit) {
    return { canvasId, pageId: intent.pageId, artboardId: "" };
  }
  const layout = layoutCanvas(topology, canvasId, requestedPage?.id);
  const page = layout.groups[0]?.page;
  const explicitPage = explicit && topology.pages.find(({ value }) => value.id === explicit.pageId)?.value;
  if (explicit && explicitPage) {
    return { artboardId: explicit.id, pageId: explicitPage.id, canvasId: explicitPage.canvasId };
  }
  const frames = layout.frames.filter(frame => frame.page.id === page?.id);
  const target = frames.find(frame => frame.artboard.approval?.status === "pending_approval") ?? frames[0];
  return { artboardId: target?.artboard.id ?? "", pageId: page?.id ?? "", canvasId };
}

export function initialCanvasView(saved: UiState | undefined) {
  const link = new URLSearchParams(location.search);
  const artboardId = link.get("artboardId") ?? "";
  const canvasId = link.get("canvasId") ?? "";
  const pageId = link.get("pageId") ?? undefined;
  const threadId = link.get("threadId") ?? undefined;
  const entry = performance.getEntriesByType("navigation")[0];
  const matchesSavedView = saved && saved.selectedIds.at(-1) === canvasId
    && (artboardId ? saved.selectedIds[0] === artboardId : saved.pageId === (pageId ?? "") || saved.pageId === "*");
  const restore = Boolean(matchesSavedView && entry && "type" in entry && entry.type === "reload"
    && history.state?.helpraDesignUrl === location.href && !threadId);
  return { artboardId, canvasId, pageId, threadId, restore };
}
