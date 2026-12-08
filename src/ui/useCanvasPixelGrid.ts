import { createContext, useLayoutEffect, useState, type RefObject } from "react";
import type { CanvasPixelGrid } from "./camera.js";
import { observeSurfacePixelGrid } from "./previewPixelGrid.js";

export const CanvasPixelGridContext = createContext<CanvasPixelGrid | undefined>(undefined);

export function useCanvasPixelGrid(surface: RefObject<HTMLDivElement | null>) {
  const [grid, setGrid] = useState(() => ({ x: 0, y: 0, dpr: window.devicePixelRatio }));
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;

    return observeSurfacePixelGrid(element, ({ left: x, top: y }, dpr) => {
      setGrid(previous => previous.x === x && previous.y === y && previous.dpr === dpr ? previous : { x, y, dpr });
    });
  }, [surface]);
  return grid;
}
