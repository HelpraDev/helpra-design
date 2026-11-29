import { useLayoutEffect, useState, type RefObject } from "react";
import type { Camera } from "./camera.js";
import type { SceneFrame } from "./scene.js";

const LARGE_PAGE_THRESHOLD = 200;

/** Keep a viewport of extra frames mounted to cover wheel/pan and retain focus on pinned boards. */
export function useVisibleCanvasFrames(
  surface: RefObject<HTMLDivElement | null>,
  frames: readonly SceneFrame[],
  camera: Camera,
  pinned: readonly (string | undefined)[],
): readonly SceneFrame[] {
  const large = frames.length > LARGE_PAGE_THRESHOLD;
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useLayoutEffect(() => {
    const element = surface.current;
    if (!large || !element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setViewport({ width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [large, surface]);

  if (!large) return frames;
  const pinnedIds = new Set(pinned);
  const left = (-viewport.width - camera.x) / camera.zoom;
  const right = (viewport.width * 2 - camera.x) / camera.zoom;
  const top = (-viewport.height - camera.y) / camera.zoom;
  const bottom = (viewport.height * 2 - camera.y) / camera.zoom;
  return frames.filter(({ artboard, position }) => pinnedIds.has(artboard.id) ||
    position.x <= right && position.x + artboard.viewport.width >= left &&
    position.y <= bottom && position.y + artboard.viewport.height >= top);
}
