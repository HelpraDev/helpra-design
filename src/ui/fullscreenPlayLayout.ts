import type { Rect, Viewport } from "../contracts/common.js";
import { previewLayoutZoom, snapToDevicePixel } from "./previewPixelGrid.js";

const stagePadding = 24;
const minimumFitSpace = 120;
// Leave room for the lift shadow after rounding the paper to device pixels.
const shadowClearance = 4;

interface FullscreenPlayLayout {
  x: number;
  y: number;
  zoom: number;
  layoutZoom: number;
  displayScale: number;
  displaySize: Viewport;
}

function fitSpace(size: number, dpr: number): number {
  const largestPaper = Math.max(Math.min(size, 1 / dpr), size - 2 * shadowClearance);
  return Math.min(largestPaper, Math.max(minimumFitSpace, size - 2 * stagePadding));
}

function centeredOrigin(origin: number, available: number, size: number, dpr: number): number {
  const leadingPixel = Math.ceil(origin * dpr) / dpr;
  const center = snapToDevicePixel(origin + (available - size) / 2, dpr);
  return Math.max(leadingPixel, center) - origin;
}

export function fullscreenPlayLayout(stage: Rect, viewport: Viewport, dpr: number): FullscreenPlayLayout | undefined {
  if (stage.width <= 0 || stage.height <= 0) return;
  const availableWidth = fitSpace(stage.width, dpr);
  const availableHeight = fitSpace(stage.height, dpr);
  const zoom = Math.min(1, availableWidth / viewport.width, availableHeight / viewport.height);
  const layoutZoom = previewLayoutZoom(viewport, zoom, dpr);
  const displaySize = {
    width: Math.max(1, Math.round(viewport.width * zoom * dpr)) / dpr,
    height: Math.max(1, Math.round(viewport.height * zoom * dpr)) / dpr,
  };
  return {
    x: centeredOrigin(stage.x, stage.width, displaySize.width, dpr),
    y: centeredOrigin(stage.y, stage.height, displaySize.height, dpr),
    zoom,
    layoutZoom,
    displayScale: zoom / layoutZoom,
    displaySize,
  };
}
