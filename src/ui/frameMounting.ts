import type { Rect } from "../contracts/common.js";

/** Screen CSS pixels added to every edge of the visible workspace, independent of zoom and DPR. */
export const MOUNT_BUFFER_PX = 160;
/** Ready frames admitted from the buffer beyond the visible ones. */
export const MAX_OVERSCAN_MOUNTS = 2;

export interface MountCandidate {
  id: string;
  /** Transformed frame bounds in screen CSS pixels. */
  rect: Rect;
  /** A validated live record is available for this frame. */
  ready: boolean;
}

export interface MountInput {
  frames: readonly MountCandidate[];
  /** Workspace clipped to the browser viewport, in screen CSS pixels. */
  viewport: Rect;
  pinned: ReadonlySet<string>;
  mounted: ReadonlySet<string>;
}

export function expandRect(rect: Rect, by: number): Rect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + by * 2, height: rect.height + by * 2 };
}

/** A positive-area intersection counts; touching edges do not. */
export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function centerDistance(rect: Rect, viewport: Rect): number {
  return Math.hypot(
    rect.x + rect.width / 2 - (viewport.x + viewport.width / 2),
    rect.y + rect.height / 2 - (viewport.y + viewport.height / 2),
  );
}

/**
 * Chooses which ready frames keep a live iframe. Visible and pinned frames always mount,
 * previously mounted frames stay while they intersect the buffer, and at most two new
 * overscan candidates are admitted by center distance, then artboard ID.
 */
export function selectMountedFrames({ frames, viewport, pinned, mounted }: MountInput): Set<string> {
  const next = new Set<string>();
  const hasViewport = viewport.width > 0 && viewport.height > 0;
  const buffer = expandRect(viewport, MOUNT_BUFFER_PX);
  const overscan: MountCandidate[] = [];
  let retained = 0;
  for (const frame of frames) {
    if (!frame.ready) continue;
    if (pinned.has(frame.id)) {
      next.add(frame.id);
      continue;
    }
    if (!hasViewport) continue;
    if (intersects(frame.rect, viewport)) next.add(frame.id);
    else if (intersects(frame.rect, buffer)) {
      if (mounted.has(frame.id)) {
        next.add(frame.id);
        retained++;
      } else overscan.push(frame);
    }
  }
  overscan.sort((a, b) => centerDistance(a.rect, viewport) - centerDistance(b.rect, viewport) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // Retained overscan frames use admission slots, so panning cannot grow the live set.
  for (const frame of overscan.slice(0, Math.max(0, MAX_OVERSCAN_MOUNTS - retained))) next.add(frame.id);
  return next;
}

export function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/** Clips the workspace bounds to the browser viewport. */
export function visibleWorkspace(bounds: Rect, innerWidth: number, innerHeight: number): Rect {
  const x = Math.max(0, bounds.x);
  const y = Math.max(0, bounds.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(innerWidth, bounds.x + bounds.width) - x),
    height: Math.max(0, Math.min(innerHeight, bounds.y + bounds.height) - y),
  };
}
