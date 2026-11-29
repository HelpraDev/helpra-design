import type { Rect } from "../contracts/common.js";
import { clampZoom, type Camera } from "./camera.js";

/** Surface-local space for frames, clear of the floating controls and open drawers. */
export function fitArea(surface: HTMLElement): Rect {
  const bounds = surface.getBoundingClientRect();
  const left = 40, right = bounds.width - 40;
  const top = 80, bottom = bounds.height - 60;
  let start = left, end = right, above = bottom, below = top;
  const drawerGap = 12;
  const drawers = surface.closest(".app-shell")?.querySelectorAll(".sidebar, .canvas-nav-panel, .inspector-panel, .discussions-panel, .approvals-panel");
  for (const drawer of drawers ?? []) {
    const box = drawer.getBoundingClientRect();
    if (!box.width || !box.height || box.right <= bounds.left + left || box.left >= bounds.left + right ||
        box.bottom <= bounds.top + top || box.top >= bounds.top + bottom) continue;
    if (drawer.matches(".sidebar, .canvas-nav-panel")) start = Math.max(start, box.right - bounds.left + drawerGap);
    else end = Math.min(end, box.left - bounds.left - drawerGap);
    above = Math.min(above, box.top - bounds.top);
    below = Math.max(below, box.bottom - bounds.top);
  }
  // On narrow screens a drawer can leave more room below it than beside it.
  const width = Math.max(1, right - left), height = Math.max(1, bottom - top);
  const areas = [
    { x: start, y: top, width: Math.max(0, end - start), height },
    { x: left, y: top, width, height: Math.max(0, above - top) },
    { x: left, y: below, width, height: Math.max(0, bottom - below) },
  ];
  return areas.reduce((best, area) => area.width * area.height > best.width * best.height ? area : best);
}

export function fitCanvas(surface: HTMLElement, boundsAtZoom: (zoom: number) => Rect | null): Camera | null {
  const viewport = fitArea(surface);
  if (!viewport.width || !viewport.height) return null;
  let zoom = 1;
  let bounds = boundsAtZoom(zoom);
  // Variant headers keep their screen height, so the group bounds depend on zoom.
  for (let i = 0; bounds && i < 8; i++) {
    const next = clampZoom(Math.min(1, viewport.width / bounds.width, viewport.height / bounds.height));
    const stable = Math.abs(zoom - next) < 0.0005;
    zoom = next;
    if (stable) break;
    bounds = boundsAtZoom(zoom);
  }
  if (!bounds) return null;
  return {
    x: viewport.x + (viewport.width - bounds.width * zoom) / 2 - bounds.x * zoom,
    y: viewport.y + (viewport.height - bounds.height * zoom) / 2 - bounds.y * zoom,
    zoom,
  };
}

/** Center one artboard cleanly inside the visible canvas area clear of floating drawers. */
export function cameraForArtboardCenter(
  surface: HTMLElement,
  frame: Rect,
): { camera: Camera; viewportCenter: { x: number; y: number } } | null {
  const viewport = fitArea(surface);
  if (!viewport.width || !viewport.height || !frame.width || !frame.height) return null;
  const zoom = clampZoom(Math.min(1, viewport.width / frame.width, viewport.height / frame.height));
  return {
    camera: {
      x: viewport.x + (viewport.width - frame.width * zoom) / 2 - frame.x * zoom,
      y: viewport.y + (viewport.height - frame.height * zoom) / 2 - frame.y * zoom,
      zoom,
    },
    viewportCenter: {
      x: viewport.x + viewport.width / 2,
      y: viewport.y + viewport.height / 2,
    },
  };
}

/** Center a specific point (e.g. a comment pin) inside the visible canvas area clear of floating drawers. */
export function cameraForPointCenter(
  surface: HTMLElement,
  point: { x: number; y: number },
  frame: Rect,
  currentZoom: number,
): { camera: Camera; viewportCenter: { x: number; y: number } } | null {
  const viewport = fitArea(surface);
  if (!viewport.width || !viewport.height || !frame.width || !frame.height) return null;
  const fitZoom = clampZoom(Math.min(1, viewport.width / frame.width, viewport.height / frame.height));
  const zoom = clampZoom(Math.max(fitZoom, Math.min(1, currentZoom)));
  const viewportCenter = {
    x: viewport.x + viewport.width / 2,
    y: viewport.y + viewport.height / 2,
  };
  return {
    camera: {
      x: viewportCenter.x - point.x * zoom,
      y: viewportCenter.y - point.y * zoom,
      zoom,
    },
    viewportCenter,
  };
}
