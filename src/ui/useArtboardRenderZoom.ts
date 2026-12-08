import { useEffect, useRef, useState } from "react";
import type { Viewport } from "../contracts/common.js";
import type { CameraStore } from "./cameraStore.js";
import { detailPreviewLayout, minimumDetailZoom } from "./previewPixelGrid.js";

// Keep the existing raster between successive mouse-wheel detents.
export const artboardZoomSettleMs = 280;

export function useArtboardRenderZoomStore(cameraStore: CameraStore): number {
  const [renderZoom, setRenderZoom] = useState(() => cameraStore.get().zoom);
  const settledRef = useRef(renderZoom);
  settledRef.current = renderZoom;
  useEffect(() => {
    let timer: number | undefined;
    let settled = settledRef.current;
    let pendingTarget: number | undefined;
    const sync = () => {
      const target = cameraStore.get().zoom;
      if (target === settled) {
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timer = undefined;
          pendingTarget = undefined;
        }
        return;
      }
      // Pure panning keeps target zoom unchanged; never reset the settle timer while panning.
      if (timer !== undefined && pendingTarget === target) return;
      if (timer !== undefined) window.clearTimeout(timer);
      pendingTarget = target;
      timer = window.setTimeout(() => {
        timer = undefined;
        pendingTarget = undefined;
        settled = target;
        settledRef.current = target;
        setRenderZoom(target);
      }, artboardZoomSettleMs);
    };
    sync();
    const unsubscribe = cameraStore.subscribe(sync);
    return () => {
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [cameraStore]);
  return renderZoom;
}

export function artboardPreviewLayout(viewport: Viewport, zoom: number, dpr: number): { size: Viewport; zoom: number } {
  // Preserve the authored CSS viewport and control dimensions in the overview.
  if (zoom < minimumDetailZoom || zoom === 1) return { size: viewport, zoom: 1 };
  return detailPreviewLayout(viewport, zoom, dpr);
}
