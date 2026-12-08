import type { Artboard } from "../contracts/project.js";
import type { RenderRecord } from "../contracts/render.js";
import { sameScene } from "../contracts/review-geometry.js";
import type { DesignClient } from "./api.js";
import type { OpenProject } from "./models.js";

export interface FrameRender {
  status: "queued" | "loading" | "ready" | "error";
  record?: RenderRecord;
  /** A newer snapshot can verify the same document without replacing its live channel. */
  verifiedRecord?: RenderRecord;
  error?: string;
}
export interface DisplayedFrame extends FrameRender {
  stagingRecord?: RenderRecord;
}
export interface FramePresentation {
  record: RenderRecord;
  recovered: boolean;
}
export type PresentFrame = (previous: RenderRecord | undefined, record: RenderRecord, evicted?: RenderRecord) => boolean;
export interface RenderQueue {
  key: string;
  retired: boolean;
  client: DesignClient;
  project: OpenProject;
  renderRevision: string;
  cache: Map<string, CachedFrame>;
  loading: Map<string, string>;
  signal: AbortSignal;
  pending: string[];
  frames: Map<string, FrameRender>;
  artboards: Map<string, Artboard>;
  retries: Map<string, number>;
  timers: Map<string, ReturnType<typeof setTimeout>>;
}
export interface CachedFrame {
  descriptor: string;
  frame: FrameRender;
}
export const CONCURRENCY = 4;
export const MAX_CAPACITY_RETRIES = 5;
export const emptyFrames = new Map<string, FrameRender>();

const descriptorCache = new WeakMap<Artboard, string>();

/** Serializes only render-affecting artboard fields; approval and transition metadata do not alter preview output. */
export function artboardDescriptor(artboard: Artboard): string {
  let cached = descriptorCache.get(artboard);
  if (cached === undefined) {
    const { approval: _approval, transitions: _transitions, position: _position, order: _order, ...renderFields } = artboard;
    cached = JSON.stringify(renderFields);
    descriptorCache.set(artboard, cached);
  }
  return cached;
}

export function cachedFrame(cache: Map<string, CachedFrame>, artboard: Artboard) {
  const cached = cache.get(artboard.id);
  return cached?.descriptor === artboardDescriptor(artboard)
    ? cached.frame
    : undefined;
}

export function readyFrames(cache: Map<string, CachedFrame>, artboards: Artboard[]) {
  const frames = new Map<string, FrameRender>();
  for (const artboard of artboards) {
    const frame = cachedFrame(cache, artboard);
    if (frame) frames.set(artboard.id, frame);
  }
  return frames;
}

export function samePreviewContent(previous: RenderRecord, next: RenderRecord): boolean {
  return previous.status === "ready" && next.status === "ready" &&
    previous.projectId === next.projectId && previous.workingCopyId === next.workingCopyId &&
    previous.artboardId === next.artboardId && previous.visibilityVersion === next.visibilityVersion &&
    previous.rendererVersion === next.rendererVersion && previous.dependencyDigest === next.dependencyDigest &&
    sameScene(previous, next);
}

export function reconcileDisplayedFrame(presentation: FramePresentation | undefined, next: FrameRender | undefined,
  expired: WeakSet<RenderRecord>): DisplayedFrame | undefined {
  const live = presentation?.record;
  const requested = next?.record;
  const available = requested && !expired.has(requested);
  if (!presentation || !live?.previewUrl || expired.has(live)) {
    return requested && !available ? { ...next, status: "queued", record: undefined } : next;
  }
  if (next?.status !== "ready" || !available) {
    if (presentation.recovered) return { status: "ready", record: live };
    return { status: "queued", ...next, record: live };
  }
  if (live === requested) return next;
  if (samePreviewContent(live, requested)) {
    return { ...next, record: live, verifiedRecord: requested.contentRevision !== live.contentRevision ? requested : undefined };
  }
  return { ...next, record: live, stagingRecord: requested };
}
