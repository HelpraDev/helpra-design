import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from "react";
import type { Rect } from "../contracts/common.js";
import type { PreviewPan, PreviewWheel } from "../contracts/render.js";
import { clampZoom, zoomAroundPoint, zoomByWheel, type Camera } from "./camera.js";
import type { CameraStore } from "./cameraStore.js";
import { PreviewWheelSeries } from "./previewWheelSeries.js";
import { fitCanvas } from "./canvasFit.js";
import { canvasGestureSurface, primaryHeld, rightHeld } from "./canvasGesture.js";

type ClientPoint = { x: number; y: number };

export function useCamera(
  cameraStore: CameraStore,
  setCamera: Dispatch<SetStateAction<Camera>>,
  panMode: boolean,
  externalRightDragRef?: { current: boolean },
  onRightPanPointer?: (surface: HTMLDivElement, point: ClientPoint) => void,
) {
  const surface = useRef<HTMLDivElement>(null);
  const rightPanPointer = useRef(onRightPanPointer);
  rightPanPointer.current = onRightPanPointer;
  const [wheelSeries] = useState(() => new PreviewWheelSeries());
  const drag = useRef<{
    source: string;
    pointerId: number;
    button: number;
    x: number;
    y: number;
    camera: Camera;
    capture?: HTMLDivElement;
    placementPointer?: ClientPoint;
    previewScreenOffset?: ClientPoint;
    duringGesture?: boolean;
    moved: boolean;
  } | null>(null);
  const gesturePointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const setRightDragMoved = useCallback(
    (moved: boolean) => {
      if (externalRightDragRef) externalRightDragRef.current = moved;
    },
    [externalRightDragRef],
  );
  const readSurfaceBounds = useCallback(() => {
    const element = surface.current;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }, []);
  const pan = useRef<{ latest?: Camera; frame: number }>({ frame: 0 });
  const readCamera = useCallback(() => pan.current.latest ?? cameraStore.get(), [cameraStore]);
  const commitCamera = useCallback((next: Camera) => {
    setCamera(next);
  }, [setCamera]);
  const takePan = useCallback(() => {
    const { latest, frame } = pan.current;
    cancelAnimationFrame(frame);
    pan.current = { frame: 0 };
    return latest;
  }, []);
  const applyPan = useCallback(() => {
    const latest = takePan();
    if (latest) commitCamera(latest);
  }, [commitCamera, takePan]);
  const [dragging, setDragging] = useState(false);
  function zoomAt(
    deltaY: number,
    deltaMode: number,
    point: { x: number; y: number },
    onAccepted?: () => void,
  ) {
    const bounds = readSurfaceBounds();
    if (!bounds || (drag.current && !drag.current.duringGesture)) return;
    const anchor = { x: point.x - bounds.left, y: point.y - bounds.top };
    onAccepted?.();
    applyWheel(previous => zoomByWheel(previous, deltaY, deltaMode, bounds.height, anchor));
  }
  function applyWheel(transform: (camera: Camera) => Camera) {
    const previous = takePan() ?? cameraStore.get();
    const next = transform(previous);
    const current = drag.current;
    if (current) {
      current.x += previous.x - current.camera.x;
      current.y += previous.y - current.camera.y;
      current.camera = next;
    }
    commitCamera(next);
  }
  function panWheel(deltaX: number, deltaY: number, deltaMode: number, onAccepted?: () => void) {
    const bounds = deltaMode === 2 ? readSurfaceBounds() : undefined;
    if (deltaMode === 2 && !bounds) return;
    const xScale = deltaMode === 1 ? 16 : (bounds?.width ?? 1);
    const yScale = deltaMode === 1 ? 16 : (bounds?.height ?? 1);
    onAccepted?.();
    applyWheel((previous) => ({
      ...previous,
      x: previous.x - deltaX * xScale,
      y: previous.y - deltaY * yScale,
    }));
  }
  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    function wheel(event: WheelEvent) {
      // Overlay forms keep their native scrolling; the canvas owns other wheels.
      if (
        event.target instanceof Element &&
        event.target.closest("[data-canvas-overlay]")
      )
        return;
      event.preventDefault();
      if (drag.current && !drag.current.duringGesture) return;
      if (event.ctrlKey || event.metaKey)
        zoomAt(event.deltaY, event.deltaMode, {
          x: event.clientX,
          y: event.clientY,
        });
      else if (event.shiftKey && !event.deltaX) panWheel(event.deltaY, 0, event.deltaMode);
      else panWheel(event.deltaX, event.deltaY, event.deltaMode);
    }
    // The initial fit may run on an interactive canvas before any preview has mounted.
    let previewHasMounted = false;
    const mayHaveQueuedWheel = () => (previewHasMounted ||= element.querySelector("iframe") !== null);
    const geometryChanged = () => wheelSeries.geometryChanged(mayHaveQueuedWheel());
    const windowChanged = () => wheelSeries.geometryChanged(mayHaveQueuedWheel(), true);
    let resolution: MediaQueryList;
    function watchResolution() {
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution.addEventListener("change", resolutionChanged, { once: true });
    }
    function resolutionChanged() { windowChanged(); watchResolution(); }
    watchResolution();
    const confirmPointer = (event: PointerEvent) => {
      if (!event.isTrusted) return;
      // The first move across a document boundary can report zero movement on both axes.
      if (event.type === "pointermove") wheelSeries.clear();
      wheelSeries.calibrateHost(event);
    };
    const pointerEvents = ["pointermove", "pointerdown", "pointerup"] as const;
    const unsubscribe = cameraStore.subscribe(geometryChanged);
    for (const type of pointerEvents) window.addEventListener(type, confirmPointer, true);
    element.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("resize", windowChanged);
    window.addEventListener("blur", windowChanged);
    return () => {
      unsubscribe();
      for (const type of pointerEvents) window.removeEventListener(type, confirmPointer, true);
      element.removeEventListener("wheel", wheel);
      window.removeEventListener("resize", windowChanged);
      window.removeEventListener("blur", windowChanged);
      resolution.removeEventListener("change", resolutionChanged);
      wheelSeries.clear();
    };
  }, [cameraStore, setCamera, wheelSeries]);
  function onPreviewWheel(event: PreviewWheel, point: ClientPoint, channelId: string, onAccepted: () => void) {
    if (event.ctrlKey || event.metaKey) {
      if (!drag.current || drag.current.duringGesture)
        wheelSeries.zoom(event, point, channelId, anchor => zoomAt(event.deltaY, event.deltaMode, anchor, onAccepted));
    } else if (!drag.current) panWheel(event.deltaX, event.deltaY, event.deltaMode, onAccepted);
  }
  function fit(boundsAtZoom: (zoom: number) => Rect | null) {
    if (!surface.current) return;
    takePan();
    const fitted = fitCanvas(surface.current, boundsAtZoom);
    if (fitted) commitCamera(fitted);
  }
  const updateDrag = useCallback((x: number, y: number) => {
    const current = drag.current;
    if (!current) return;
    if (current.previewScreenOffset && current.placementPointer) {
      current.placementPointer.x = x;
      current.placementPointer.y = y;
    }
    pan.current.latest = {
      ...current.camera,
      x: current.camera.x + x - current.x,
      y: current.camera.y + y - current.y,
    };
    if (!pan.current.frame) pan.current.frame = requestAnimationFrame(applyPan);
  }, [applyPan]);
  const endDrag = useCallback(() => {
    const current = drag.current;
    drag.current = null;
    applyPan();
    if (current?.placementPointer && surface.current) rightPanPointer.current?.(surface.current, current.placementPointer);
    if (current?.button === 2) setRightDragMoved(current.moved);
    if (current?.capture?.hasPointerCapture(current.pointerId))
      current.capture.releasePointerCapture(current.pointerId);
    setDragging(false);
  }, [applyPan, setRightDragMoved]);
  useEffect(() => {
    function continuePreviewDrag(event: PointerEvent | MouseEvent) {
      const current = drag.current;
      if (!current || current.source === "surface") return;
      if ("pointerId" in event && event.pointerId !== current.pointerId) return;
      const move = event.type === "pointermove";
      if (!move && event.type !== "pointercancel" && event.button !== current.button) return;
      if (move && !buttonHeld(current.button, event.buttons)) {
        endDrag();
        return;
      }
      if (current.previewScreenOffset && event.type !== "pointercancel") updateDrag(event.clientX, event.clientY);
      if (!move) endDrag();
    }
    function endOnWindowBlur(event: FocusEvent) {
      if (event.target === window) endDrag();
    }
    // Chromium can deliver the release to the editor after an iframe started the pan.
    window.addEventListener("pointermove", continuePreviewDrag, { capture: true, passive: true });
    window.addEventListener("pointerup", continuePreviewDrag, { capture: true, passive: true });
    window.addEventListener("mouseup", continuePreviewDrag, { capture: true, passive: true });
    window.addEventListener("pointercancel", continuePreviewDrag, { capture: true, passive: true });
    window.addEventListener("blur", endOnWindowBlur, { capture: true, passive: true });
    window.addEventListener("pagehide", endDrag, { passive: true });
    return () => {
      window.removeEventListener("pointermove", continuePreviewDrag, true);
      window.removeEventListener("pointerup", continuePreviewDrag, true);
      window.removeEventListener("mouseup", continuePreviewDrag, true);
      window.removeEventListener("pointercancel", continuePreviewDrag, true);
      window.removeEventListener("blur", endOnWindowBlur, true);
      window.removeEventListener("pagehide", endDrag);
      const current = drag.current;
      drag.current = null;
      gesturePointer.current = null;
      takePan();
      if (current?.capture?.hasPointerCapture(current.pointerId))
        current.capture.releasePointerCapture(current.pointerId);
    };
  }, [endDrag, takePan, updateDrag]);
  function buttonHeld(button: number, buttons: number) {
    return (buttons & (button === 1 ? 4 : button === 2 ? 2 : 1)) !== 0;
  }
  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (
      drag.current ||
      !(
        event.button === 1 ||
        event.button === 2 ||
        (panMode && event.button === 0)
      )
    )
      return;
    const isRightButton = event.button === 2;
    if (isRightButton) setRightDragMoved(false);
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    drag.current = {
      source: "surface",
      pointerId: event.pointerId,
      button: event.button,
      x: event.clientX,
      y: event.clientY,
      camera: readCamera(),
      capture: event.currentTarget,
      moved: !isRightButton,
      placementPointer: isRightButton ? { x: event.clientX, y: event.clientY } : undefined,
    };
    if (drag.current.placementPointer) rightPanPointer.current?.(event.currentTarget, drag.current.placementPointer);
    if (!isRightButton) setDragging(true);
  }
  function startGesturePan(pointer: NonNullable<typeof gesturePointer.current>, surface: HTMLDivElement) {
    if (drag.current) return false;
    setRightDragMoved(false);
    // Preserve the drawing or region's existing capture when buttons are chorded.
    let capture: HTMLDivElement | undefined;
    if (!surface.hasPointerCapture(pointer.id)) {
      surface.setPointerCapture(pointer.id);
      capture = surface;
    }
    drag.current = {
      source: "surface", pointerId: pointer.id, button: 2, x: pointer.x, y: pointer.y,
      camera: readCamera(), capture, moved: false, duringGesture: true,
    };
    return true;
  }
  function onGesturePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    const layer = canvasGestureSurface(event.target);
    if (!layer || !event.isPrimary) return false;
    if (event.button !== 0 && event.button !== 2) return false;
    const pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    gesturePointer.current = pointer;
    if (event.button === 0) return true;
    const started = startGesturePan(pointer, layer);
    if (started) event.preventDefault();
    return started;
  }
  function onGestureMouseDown(event: ReactMouseEvent<HTMLDivElement>) {
    const layer = canvasGestureSurface(event.target);
    const pointer = gesturePointer.current;
    if (!layer || event.button !== 2 || !pointer || !layer.hasPointerCapture(pointer.id)) return false;
    return startGesturePan({ id: pointer.id, x: event.clientX, y: event.clientY }, layer);
  }
  function onGestureMouseUp(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.button === 2 && drag.current?.duringGesture) endDrag();
  }
  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const pointer = gesturePointer.current;
    let started = false;
    if (pointer?.id === event.pointerId) {
      const layer = canvasGestureSurface(event.target);
      if (!drag.current && rightHeld(event.buttons) && layer?.hasPointerCapture(pointer.id)) {
        // Chromium normally reports a second button press as a pointermove.
        const origin = event.button === 2 ? { id: pointer.id, x: event.clientX, y: event.clientY } : pointer;
        started = startGesturePan(origin, layer);
      }
      gesturePointer.current = { id: pointer.id, x: event.clientX, y: event.clientY };
    }
    const current = drag.current;
    if (current?.source !== "surface" || current.pointerId !== event.pointerId)
      return started;
    if (current.placementPointer) {
      current.placementPointer.x = event.clientX;
      current.placementPointer.y = event.clientY;
    }
    if (!buttonHeld(current.button, event.buttons)) {
      endDrag();
      return started;
    }
    if (!current.moved) {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) <= (current.duringGesture ? 0 : 4)) return started;
      current.moved = true;
      setDragging(true);
    }
    event.preventDefault();
    updateDrag(event.clientX, event.clientY);
    return started;
  }
  function onPointerEnd(event: ReactPointerEvent<HTMLDivElement>) {
    const current = drag.current;
    const lostCapture = event.type === "lostpointercapture";
    if (gesturePointer.current?.id === event.pointerId && (!primaryHeld(event.buttons) || event.type === "pointercancel"))
      gesturePointer.current = null;
    if (current?.source !== "surface" || current.pointerId !== event.pointerId)
      return;
    if (current.duringGesture && rightHeld(event.buttons)) {
      if (lostCapture) {
        const layer = canvasGestureSurface(event.target);
        layer?.setPointerCapture(event.pointerId);
        current.capture = layer ?? undefined;
      }
      if (event.type !== "pointercancel") return;
    }
    if (event.type === "pointerup") {
      if (current.placementPointer) current.placementPointer = { x: event.clientX, y: event.clientY };
      if (current.moved) updateDrag(event.clientX, event.clientY);
    }
    endDrag();
    return Boolean(current.placementPointer);
  }
  function onPreviewPan(renderId: string, event: PreviewPan, origin?: ClientPoint) {
    const source = `preview:${renderId}`;
    if (event.phase === "start") {
      if (drag.current) return;
      drag.current = {
        source,
        pointerId: event.pointerId,
        button: event.button,
        // Screen deltas survive iframe motion. One projection at press time also puts host input in the same space.
        previewScreenOffset: origin && { x: origin.x - event.screenX, y: origin.y - event.screenY },
        placementPointer: origin,
        x: origin?.x ?? event.screenX,
        y: origin?.y ?? event.screenY,
        camera: readCamera(),
        moved: true,
      };
      setDragging(true);
      return;
    }
    const current = drag.current;
    if (
      current?.source !== source ||
      current.pointerId !== event.pointerId ||
      current.button !== event.button
    )
      return;
    if (event.phase === "end" || (event.phase === "move" && buttonHeld(current.button, event.buttons))) {
      const offset = current.previewScreenOffset;
      updateDrag(event.screenX + (offset?.x ?? 0), event.screenY + (offset?.y ?? 0));
      if (event.phase === "move") return;
    }
    endDrag();
  }
  function cancelPreviewPan(renderId: string) {
    if (drag.current?.source === `preview:${renderId}`) endDrag();
  }
  function zoomBy(factor: number) {
    const base = takePan() ?? cameraStore.get();
    const bounds = readSurfaceBounds();
    const center = { x: (bounds?.width ?? 0) / 2, y: (bounds?.height ?? 0) / 2 };
    commitCamera(zoomAroundPoint(base, clampZoom(base.zoom * factor), center));
  }
  return {
    surface,
    readCamera,
    dragging,
    fit,
    onPointerDown,
    onGesturePointerDown,
    onGestureMouseDown,
    onGestureMouseUp,
    onPointerMove,
    isRightPan: (id: number) => drag.current?.pointerId === id && Boolean(drag.current.placementPointer),
    onPointerEnd,
    onPreviewPan,
    onPreviewWheel,
    cancelPreviewPan,
    zoomIn: () => zoomBy(1.2),
    zoomOut: () => zoomBy(1 / 1.2),
    zoomTo: (zoom: number) => zoomBy(zoom / readCamera().zoom),
  };
}
