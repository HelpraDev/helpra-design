import type { Artboard, Page } from "../contracts/project.js";
import type { Rect } from "../contracts/common.js";
import type { Topology } from "./models.js";

export interface SceneFrame {
  artboard: Artboard;
  page: Page;
  position: { x: number; y: number };
}
export interface SceneGroup {
  page: Page;
  offset: { x: number; y: number };
  bounds: Rect | null;
}
export interface CanvasScene {
  canvasId: string;
  frames: SceneFrame[];
  groups: SceneGroup[];
  bounds: Rect | null;
}

const GROUP_GAP = 160;
const byOrder = (a: { order: number; id: string }, b: typeof a) =>
  a.order - b.order || a.id.localeCompare(b.id);

export function frameBounds(frame: SceneFrame): Rect {
  return { ...frame.position, ...frame.artboard.viewport };
}

export function unionBounds(rects: Rect[]): Rect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((rect) => rect.x));
  const y = Math.min(...rects.map((rect) => rect.y));
  return {
    x,
    y,
    width: Math.max(...rects.map((rect) => rect.x + rect.width)) - x,
    height: Math.max(...rects.map((rect) => rect.y + rect.height)) - y,
  };
}

function overlaps(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/** Page is a group on one canvas. Display offsets never mutate source positions. */
export function layoutCanvas(
  topology: Topology,
  canvasId: string,
  pageId?: string,
): CanvasScene {
  const frames: SceneFrame[] = [];
  const groups: SceneGroup[] = [];
  const placed: Rect[] = [];
  const pages = topology.pages
    .map(({ value }) => value)
    .filter(
      (page) => page.canvasId === canvasId && (!pageId || page.id === pageId),
    )
    .toSorted(byOrder);
  for (const page of pages) {
    const artboards = topology.artboards
      .map(({ value }) => value)
      .filter((artboard) => artboard.pageId === page.id)
      .toSorted(byOrder);
    const sourceBounds = unionBounds(
      artboards.map((artboard) => ({
        ...artboard.position,
        ...artboard.viewport,
      })),
    );
    let offsetY = 0;
    if (sourceBounds && placed.some((bounds) => overlaps(bounds, sourceBounds)))
      offsetY =
        Math.max(...placed.map((bounds) => bounds.y + bounds.height)) +
        GROUP_GAP -
        sourceBounds.y;
    const bounds = sourceBounds
      ? { ...sourceBounds, y: sourceBounds.y + offsetY }
      : null;
    if (bounds) placed.push(bounds);
    groups.push({ page, offset: { x: 0, y: offsetY }, bounds });
    for (const artboard of artboards)
      frames.push({
        artboard,
        page,
        position: { x: artboard.position.x, y: artboard.position.y + offsetY },
      });
  }
  return { canvasId, frames, groups, bounds: unionBounds(placed) };
}

/** Measured annotation extents affect explicit fit, never frame packing. */
export function withAnnotationBounds(
  scene: CanvasScene,
  annotations: ReadonlyMap<string, Rect[]>,
): CanvasScene {
  const groups = scene.groups.map((group) => ({
    ...group,
    bounds: unionBounds([
      ...(group.bounds ? [group.bounds] : []),
      ...(annotations.get(group.page.id) ?? []).map((rect) => ({
        ...rect,
        x: rect.x + group.offset.x,
        y: rect.y + group.offset.y,
      })),
    ]),
  }));
  return {
    ...scene,
    groups,
    bounds: unionBounds(
      groups.flatMap((group) => (group.bounds ? [group.bounds] : [])),
    ),
  };
}

export function canvasForArtboard(
  topology: Topology,
  artboardId: string,
): string {
  const pageId = topology.artboards.find(({ value }) => value.id === artboardId)
    ?.value.pageId;
  return (
    topology.pages.find(({ value }) => value.id === pageId)?.value.canvasId ??
    ""
  );
}
