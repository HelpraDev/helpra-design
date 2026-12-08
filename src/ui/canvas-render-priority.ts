import type { Rect } from "../contracts/common.js";
import { projectArtboardOrigin, type Camera } from "./camera.js";
import type { SceneFrame } from "./scene.js";
import { expandRect, intersects, MAX_OVERSCAN_MOUNTS, MOUNT_BUFFER_PX } from "./frameMounting.js";

interface Candidate { id: string; rect: Rect }

/** All measurements are CSS pixels after the restored camera transform. */
export function rankFrameRects(frames: Candidate[], viewport: Rect, selectedId: string) {
 // Render admission and live mounting share one screen-space buffer.
 const near = expandRect(viewport, MOUNT_BUFFER_PX);
 const distance = (rect: Rect) => Math.hypot(rect.x + rect.width / 2 - viewport.x - viewport.width / 2, rect.y + rect.height / 2 - viewport.y - viewport.height / 2);
 const byDistance = (a: Candidate, b: Candidate) => distance(a.rect) - distance(b.rect) || a.id.localeCompare(b.id);
 const visible = frames.filter(frame => intersects(frame.rect, viewport)).sort((a, b) => Number(b.id === selectedId) - Number(a.id === selectedId) || byDistance(a, b));
 return { visible: visible.map(frame => frame.id), near: frames.filter(frame => !intersects(frame.rect, viewport) && intersects(frame.rect, near)).sort(byDistance).slice(0, MAX_OVERSCAN_MOUNTS).map(frame => frame.id) };
}

function visibleSurfaceViewport(surface: Element): Rect | null {
 const bounds = surface.getBoundingClientRect();
 const x = Math.max(0, bounds.x), y = Math.max(0, bounds.y);
 const viewport = { x, y, width: Math.max(0, Math.min(innerWidth, bounds.right) - x), height: Math.max(0, Math.min(innerHeight, bounds.bottom) - y) };
 return viewport.width && viewport.height ? viewport : null;
}

/**
 * Pure math ranking using one workspace bounds read instead of O(N) per-artboard
 * getBoundingClientRect() layout flushes on large canvases (80+ artboards).
 */
export function rankSceneFrames(
 elements: ReadonlyMap<string, HTMLElement>,
 frames: readonly SceneFrame[],
 camera: Camera,
 selectedId: string,
): { visible: string[]; near: string[] } {
 const surface = elements.values().next().value?.closest(".workspace");
 if (!surface) return { visible: [], near: [] };
 const bounds = surface.getBoundingClientRect();
 const x = Math.max(0, bounds.x), y = Math.max(0, bounds.y);
 const viewport = { x, y, width: Math.max(0, Math.min(innerWidth, bounds.right) - x), height: Math.max(0, Math.min(innerHeight, bounds.bottom) - y) };
 if (!viewport.width || !viewport.height) return { visible: [], near: [] };
 const dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
  ? window.devicePixelRatio
  : 1;
 const pixelGrid = { x: bounds.x, y: bounds.y, dpr };
 const candidates: Candidate[] = [];
 for (const frame of frames) {
  if (!elements.has(frame.artboard.id)) continue;
  const origin = projectArtboardOrigin(camera, frame.position, pixelGrid);
  candidates.push({
   id: frame.artboard.id,
   rect: {
    x: bounds.x + origin.x,
    y: bounds.y + origin.y,
    width: frame.artboard.viewport.width * camera.zoom,
    height: frame.artboard.viewport.height * camera.zoom,
   },
  });
 }
 return rankFrameRects(candidates, viewport, selectedId);
}

export function rankCanvasFrames(elements: ReadonlyMap<string, HTMLElement>, selectedId: string) {
 const surface = elements.values().next().value?.closest(".workspace");
 if (!surface) return { visible: [], near: [] };
 const viewport = visibleSurfaceViewport(surface);
 if (!viewport) return { visible: [], near: [] };
 // Batch layout reads before queue state writes, including DevTools/resized viewports.
 return rankFrameRects([...elements].map(([id, element]) => ({ id, rect: element.getBoundingClientRect() })), viewport, selectedId);
}
