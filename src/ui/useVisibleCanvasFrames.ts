import { useLayoutEffect, useState, type RefObject } from "react";
import type { Camera } from "./camera.js";
import type { CameraStore } from "./cameraStore.js";
import type { SceneFrame } from "./scene.js";

const LARGE_PAGE_THRESHOLD = 200;

function filterVisibleFrames(
  frames: readonly SceneFrame[],
  viewport: { width: number; height: number },
  camera: Camera,
  pinned: readonly (string | undefined)[],
): readonly SceneFrame[] {
  const pinnedIds = new Set(pinned);
  const left = (-viewport.width - camera.x) / camera.zoom;
  const right = (viewport.width * 2 - camera.x) / camera.zoom;
  const top = (-viewport.height - camera.y) / camera.zoom;
  const bottom = (viewport.height * 2 - camera.y) / camera.zoom;
  return frames.filter(({ artboard, position }) => pinnedIds.has(artboard.id) ||
    position.x <= right && position.x + artboard.viewport.width >= left &&
    position.y <= bottom && position.y + artboard.viewport.height >= top);
}

function sameFrameList(a: readonly SceneFrame[], b: readonly SceneFrame[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Keep a viewport of extra frames mounted to cover wheel/pan and retain focus on pinned boards. */
export function useVisibleCanvasFrames(
  surface: RefObject<HTMLDivElement | null>,
  frames: readonly SceneFrame[],
  cameraStore: CameraStore,
  pinned: readonly (string | undefined)[],
): readonly SceneFrame[] {
  const large = frames.length > LARGE_PAGE_THRESHOLD;
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const [visible, setVisible] = useState<readonly SceneFrame[]>(() =>
    large ? filterVisibleFrames(frames, { width: window.innerWidth, height: window.innerHeight }, cameraStore.get(), pinned) : frames,
  );
  useLayoutEffect(() => {
    const element = surface.current;
    if (!large || !element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setViewport(prev => prev.width === width && prev.height === height ? prev : { width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [large, surface]);

  useLayoutEffect(() => {
    if (!large) return;
    const update = () => {
      const next = filterVisibleFrames(frames, viewport, cameraStore.get(), pinned);
      setVisible(prev => sameFrameList(prev, next) ? prev : next);
    };
    update();
    return cameraStore.subscribe(update);
  }, [large, frames, viewport, cameraStore, pinned]);

  return large ? visible : frames;
}
