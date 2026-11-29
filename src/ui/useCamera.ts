import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent,
  type SetStateAction,
} from "react";
import type { Rect } from "../contracts/common.js";
import type { PreviewPan, PreviewWheel, PreviewZoomWheel } from "../contracts/render.js";
import { clampZoom, type Camera } from "./camera.js";
import { fitCanvas } from "./canvasFit.js";

export function useCamera(
  camera: Camera,
  setCamera: Dispatch<SetStateAction<Camera>>,
  panMode: boolean,
  externalRightDragRef?: { current: boolean },
) {
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    source: string;
    pointerId: number;
    button: number;
    x: number;
    y: number;
    camera: Camera;
    capture?: HTMLDivElement;
    moved: boolean;
  } | null>(null);
  const lastRightDragMoved = useRef(false);
  const setRightDragMoved = useCallback(
    (moved: boolean) => {
      lastRightDragMoved.current = moved;
      if (externalRightDragRef) externalRightDragRef.current = moved;
    },
    [externalRightDragRef],
  );
  const currentCamera = useRef(camera);
  currentCamera.current = camera;
  const [dragging, setDragging] = useState(false);
  const wheelScreenOffset = useRef<{
    window: string;
    x: number;
    y: number;
  } | null>(null);
  function windowGeometry() {
    return [
      window.screenX,
      window.screenY,
      window.innerWidth,
      window.innerHeight,
      window.outerWidth,
      window.outerHeight,
    ].join(":");
  }
  function zoomAt(
    deltaY: number,
    deltaMode: number,
    point: { x: number; y: number },
  ) {
    const bounds = surface.current?.getBoundingClientRect();
    if (!bounds || drag.current) return;
    const pixels =
      deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? bounds.height : 1);
    const x = point.x - bounds.left;
    const y = point.y - bounds.top;
    setCamera((previous) => {
      const zoom = clampZoom(previous.zoom * Math.exp(-pixels * 0.006));
      return {
        zoom,
        x: x - ((x - previous.x) * zoom) / previous.zoom,
        y: y - ((y - previous.y) * zoom) / previous.zoom,
      };
    });
  }
  function panWheel(deltaX: number, deltaY: number, deltaMode: number) {
    const bounds = deltaMode === 2 ? surface.current?.getBoundingClientRect() : undefined;
    if (deltaMode === 2 && !bounds) return;
    const xScale = deltaMode === 1 ? 16 : (bounds?.width ?? 1);
    const yScale = deltaMode === 1 ? 16 : (bounds?.height ?? 1);
    setCamera((previous) => ({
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
      if (drag.current) return;
      wheelScreenOffset.current = {
        window: windowGeometry(),
        x: event.clientX - event.screenX,
        y: event.clientY - event.screenY,
      };
      if (event.ctrlKey || event.metaKey)
        zoomAt(event.deltaY, event.deltaMode, {
          x: event.clientX,
          y: event.clientY,
        });
      else panWheel(event.deltaX, event.deltaY, event.deltaMode);
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [setCamera]);
  function onPreviewZoomWheel(
    event: PreviewZoomWheel,
    point: { x: number; y: number },
  ) {
    const geometry = windowGeometry();
    if (wheelScreenOffset.current?.window !== geometry)
      wheelScreenOffset.current = {
        window: geometry,
        x: point.x - event.screenX,
        y: point.y - event.screenY,
      };
    // Calibrate once, then use stable screen coordinates while the iframe moves.
    const offset = wheelScreenOffset.current;
    zoomAt(event.deltaY, event.deltaMode, {
      x: event.screenX + offset.x,
      y: event.screenY + offset.y,
    });
  }
  function onPreviewWheel(event: PreviewWheel, point: { x: number; y: number }) {
    if (drag.current) return;
    if (event.ctrlKey || event.metaKey) onPreviewZoomWheel(event, point);
    else panWheel(event.deltaX, event.deltaY, event.deltaMode);
  }
  function fit(boundsAtZoom: (zoom: number) => Rect | null) {
    if (!surface.current) return;
    const fitted = fitCanvas(surface.current, boundsAtZoom);
    if (fitted) setCamera(fitted);
  }
  const endDrag = useCallback(() => {
    const current = drag.current;
    drag.current = null;
    if (current?.button === 2) setRightDragMoved(current.moved);
    if (current?.capture?.hasPointerCapture(current.pointerId))
      current.capture.releasePointerCapture(current.pointerId);
    setDragging(false);
  }, [setRightDragMoved]);
  useEffect(() => {
    window.addEventListener("blur", endDrag);
    window.addEventListener("pagehide", endDrag);
    return () => {
      window.removeEventListener("blur", endDrag);
      window.removeEventListener("pagehide", endDrag);
      const current = drag.current;
      drag.current = null;
      if (current?.capture?.hasPointerCapture(current.pointerId))
        current.capture.releasePointerCapture(current.pointerId);
    };
  }, [endDrag]);
  function updateDrag(x: number, y: number) {
    const current = drag.current;
    if (!current) return;
    setCamera({
      ...current.camera,
      x: current.camera.x + x - current.x,
      y: current.camera.y + y - current.y,
    });
  }
  function buttonHeld(button: number, buttons: number) {
    return (buttons & (button === 1 ? 4 : button === 2 ? 2 : 1)) !== 0;
  }
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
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
      camera: currentCamera.current,
      capture: event.currentTarget,
      moved: !isRightButton,
    };
    if (!isRightButton) setDragging(true);
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (current?.source !== "surface" || current.pointerId !== event.pointerId)
      return;
    if (!buttonHeld(current.button, event.buttons)) {
      endDrag();
      return;
    }
    if (!current.moved) {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) <= 4) return;
      current.moved = true;
      setDragging(true);
    }
    event.preventDefault();
    updateDrag(event.clientX, event.clientY);
  }
  function onPointerEnd(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (current?.source !== "surface" || current.pointerId !== event.pointerId)
      return;
    if (event.type === "pointerup" && current.moved) updateDrag(event.clientX, event.clientY);
    endDrag();
  }
  function onPreviewPan(renderId: string, event: PreviewPan) {
    const source = `preview:${renderId}`;
    if (event.phase === "start") {
      if (drag.current) return;
      drag.current = {
        source,
        pointerId: event.pointerId,
        button: event.button,
        x: event.screenX,
        y: event.screenY,
        camera: currentCamera.current,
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
    if (event.phase === "move" && buttonHeld(current.button, event.buttons))
      updateDrag(event.screenX, event.screenY);
    else {
      if (event.phase === "end") updateDrag(event.screenX, event.screenY);
      endDrag();
    }
  }
  function cancelPreviewPan(renderId: string) {
    if (drag.current?.source === `preview:${renderId}`) endDrag();
  }
  function zoomBy(factor: number) {
    const bounds = surface.current?.getBoundingClientRect();
    setCamera((value) => {
      const zoom = clampZoom(value.zoom * factor);
      const x = (bounds?.width ?? 0) / 2;
      const y = (bounds?.height ?? 0) / 2;
      return {
        zoom,
        x: x - ((x - value.x) * zoom) / value.zoom,
        y: y - ((y - value.y) * zoom) / value.zoom,
      };
    });
  }
  return {
    surface,
    dragging,
    lastRightDragMoved,
    fit,
    onPointerDown,
    onPointerMove,
    onPointerEnd,
    onPreviewPan,
    onPreviewZoomWheel,
    onPreviewWheel,
    cancelPreviewPan,
    zoomIn: () => zoomBy(1.2),
    zoomOut: () => zoomBy(1 / 1.2),
    zoomTo: (zoom: number) => zoomBy(zoom / currentCamera.current.zoom),
  };
}
