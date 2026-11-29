import type { Artboard } from "../contracts/project.js";
import type { RenderRecord } from "../contracts/render.js";
import type { DesignClient } from "./api.js";
import type { OpenProject } from "./models.js";

export interface FrameRender {
  status: "queued" | "loading" | "ready" | "error";
  record?: RenderRecord;
  error?: string;
}
export interface RenderQueue {
  key: string;
  retired: boolean;
  client: DesignClient;
  project: OpenProject;
  renderRevision: string;
  cache: Map<string, CachedFrame>;
  loading: Map<string, string>;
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
export const CONCURRENCY = 2;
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
