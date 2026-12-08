import type { UiState } from '../contracts/ui-session.js';
import { stripOrcaTabMarker } from '../contracts/orca-browser-context.js';
import type { NavigationSelection } from "../contracts/context-navigation.types.js";
import { frameApproval, type ApprovalOverrides } from "./approvals/approvalUtils.js";
import type { Topology } from "./models.js";
import { localOrcaTabUrl } from "./orcaBrowserContext.js";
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

export type OpeningCamera = "pending" | "settled" | { artboardId: string | null };

export function resolveCanvasNavigation(
  topology: Topology,
  intent: CanvasNavigationIntent,
  approvals?: ApprovalOverrides,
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
  const target = frames.find(frame => frameApproval(frame.artboard, approvals)?.status === "pending_approval") ?? frames[0];
  return { artboardId: target?.artboard.id ?? "", pageId: page?.id ?? "", canvasId };
}

export function navigationPageProgress(
  topology: Topology,
  selection: NavigationSelection,
  explicitPageId?: string,
): { loaded: number; total: number } | null {
  const canvas = topology.canvases.find(({ value }) => value.id === selection.canvasId)?.value;
  const page = topology.pages.find(({ value }) => value.id === selection.pageId)?.value;
  if (!canvas || !page) return null;
  if (!explicitPageId && topology.pages.filter(({ value }) => value.canvasId === canvas.id).length !== canvas.pagePaths.length) return null;
  const loaded = topology.artboards.filter(({ value }) => value.pageId === page.id).length;
  return { loaded, total: page.artboardPaths.length };
}

export function resolveOpeningCanvas(
  topology: Topology,
  target: NavigationSelection,
  intent: ReturnType<typeof initialCanvasView>,
  complete: boolean,
): { selection: NavigationSelection; focus: boolean } | null {
  const { artboardId, pageId } = intent;
  const matchesPageSelection = target.pageId === pageId && target.artboardId === artboardId;
  if (intent.restore && (!pageId || matchesPageSelection)) return { selection: target, focus: false };
  if (intent.allPages) return complete ? {
    selection: { canvasId: target.canvasId, pageId: "", artboardId: artboardId ? target.artboardId : "" },
    focus: true,
  } : null;
  if (!complete && artboardId && target.artboardId === artboardId) {
    // The navigation hint identifies a page even before its target frame arrives.
    return { selection: target, focus: topology.artboards.some(({ value }) => value.id === artboardId) };
  }
  const selection = resolveCanvasNavigation(topology, {
    canvasId: target.canvasId, pageId, targetArtboardId: artboardId,
  });
  if (complete) return { selection, focus: true };
  const progress = navigationPageProgress(topology, selection, pageId);
  if (!progress || (!progress.loaded && progress.total)) return null;
  // Display available frames while waiting to choose the page's definitive default.
  return { selection, focus: progress.loaded === progress.total };
}

export function setCanvasPageQuery(params: URLSearchParams, pageId?: string): void {
  if (pageId === "*") params.set("allPages", "1");
  else params.delete("allPages");
  if (pageId && pageId !== "*") params.set("pageId", pageId);
  else params.delete("pageId");
}

export function replaceCanvasRoute(url: URL, copy: string, canvas: string, artboard: string, page?: string): void {
  url.searchParams.set("workingCopyId", copy);
  if (artboard) url.searchParams.set("artboardId", artboard);
  else url.searchParams.delete("artboardId");
  setCanvasPageQuery(url.searchParams, page);
  if (canvas) url.searchParams.set("canvasId", canvas);
  else url.searchParams.delete("canvasId");
  const href = stripOrcaTabMarker(url).href;
  history.replaceState({ helpraDesignUrl: href }, "", localOrcaTabUrl(url));
}

export function initialCanvasView(saved: UiState | undefined) {
  const link = new URLSearchParams(location.search);
  const pageId = link.get("pageId") ?? undefined;
  const artboardId = link.get("artboardId") ?? "";
  const explicitAllPages = !pageId && link.get("allPages") === "1";
  const threadId = link.get("threadId") ?? undefined;
  const entry = performance.getEntriesByType("navigation")[0];
  const reload = entry && "type" in entry && entry.type === "reload";
  const ownReload = reload && history.state?.helpraDesignUrl === stripOrcaTabMarker(new URL(location.href)).href && !threadId;
  const savedCanvasId = saved?.selectedIds.at(-1);
  const restoreAllPages = reload && !threadId && !pageId && !artboardId && saved?.pageId === "*";
  const canvasId = link.get("canvasId") ?? (restoreAllPages ? savedCanvasId : undefined) ?? "";
  const matchesSavedCanvas = savedCanvasId === canvasId;
  const allPages = explicitAllPages || Boolean(restoreAllPages && matchesSavedCanvas);
  const matchesSavedView = saved && matchesSavedCanvas
    && (saved.pageId === "*") === allPages
    && (!pageId || saved.pageId === pageId)
    && (artboardId ? saved.selectedIds[0] === artboardId : allPages || (saved.pageId ?? "") === (pageId ?? ""));
  const restore = Boolean(matchesSavedView && ownReload);
  return { artboardId, canvasId, pageId, allPages, threadId, restore };
}
