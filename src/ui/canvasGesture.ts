import { createContext, type PointerEvent, type RefObject } from "react";
import type { Camera } from "./camera.js";
import type { CameraStore } from "./cameraStore.js";

export const CanvasGestureContext = createContext<{
  store: CameraStore;
  read: () => Camera;
  workspace: RefObject<HTMLDivElement | null>;
  retainFrame: (artboardId: string, retained: boolean) => void;
} | null>(null);

export function canvasGestureSurface(target: EventTarget | null): HTMLDivElement | null {
  if (!(target instanceof Element) || target.closest("input, textarea, [contenteditable]")) return null;
  return target.closest<HTMLDivElement>("[data-canvas-gesture]");
}

export const primaryHeld = (buttons: number) => (buttons & 1) !== 0;
export const rightHeld = (buttons: number) => (buttons & 2) !== 0;

export function restorePrimaryCapture(event: PointerEvent<HTMLDivElement>): boolean {
  if (!primaryHeld(event.buttons)) return false;
  // Chromium may drop the capture on releasing the other mouse button.
  event.currentTarget.setPointerCapture(event.pointerId);
  return true;
}
