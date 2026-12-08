import { localized } from "./localizedCopy.js";
import { useCallback, useContext, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { Rect } from "../contracts/common.js";
import { CanvasGestureContext, primaryHeld, restorePrimaryCapture } from "./canvasGesture.js";
import { clientCanvasPoint } from "./pointerCanvasPoint.js";

interface Point { x: number; y: number }
interface Props {
  artboardId: string;
  viewport: { width: number; height: number };
  onPick?: (point: Point) => void;
  onRegion: (rect: Rect, start: Point) => void;
}

export function RegionSelector({ artboardId, viewport, onPick, onRegion }: Props) {
  const surface = useRef<HTMLDivElement>(null);
  const camera = useContext(CanvasGestureContext);
  const retainFrame = camera?.retainFrame;
  const gesture = useRef<{
    id: number;
    start: Point;
    origin: Point | null;
    client: Point;
    latest: Point;
    dragged: boolean;
  } | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);

  const releaseGesture = useCallback((element: HTMLDivElement | null) => {
    const current = gesture.current;
    gesture.current = null;
    if (!current) return;
    retainFrame?.(artboardId, false);
    if (element?.hasPointerCapture(current.id)) element.releasePointerCapture(current.id);
  }, [artboardId, retainFrame]);

  const cancel = useCallback(() => {
    releaseGesture(surface.current);
    setRect(null);
  }, [releaseGesture]);

  useLayoutEffect(() => {
    const element = surface.current;
    window.addEventListener("blur", cancel);
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pagehide", cancel);
      // Leaving the tool can unmount the capture surface before the held button is released.
      releaseGesture(element);
    };
  }, [cancel, releaseGesture]);

  useLayoutEffect(() => {
    const store = camera?.store;
    if (!store) return;
    return store.subscribe(() => {
      const current = gesture.current;
      if (current?.dragged) setRect(boundsAt(current.start, current.latest, current.origin));
    });
  }, [camera?.store]);

  function pointAt(client: Point, origin: Point | null): Point {
    const workspace = camera?.workspace.current;
    if (origin && workspace && camera) {
      const point = clientCanvasPoint(workspace, client, camera.read());
      return clampPoint({ x: point.x - origin.x, y: point.y - origin.y });
    }
    const bounds = surface.current?.getBoundingClientRect();
    return bounds ? clampPoint({ x: (client.x - bounds.left) * viewport.width / bounds.width,
      y: (client.y - bounds.top) * viewport.height / bounds.height }) : { x: 0, y: 0 };
  }

  function clampPoint(point: Point): Point {
    return {
      x: Math.max(0, Math.min(viewport.width, point.x)),
      y: Math.max(0, Math.min(viewport.height, point.y)),
    };
  }

  function boundsAt(start: Point, client: Point, origin: Point | null): Rect {
    const end = pointAt(client, origin);
    return {
      x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
      width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y),
    };
  }

  function move(event: MouseEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current) return null;
    current.latest = { x: event.clientX, y: event.clientY };
    // Measure hand jitter in screen CSS pixels, independent of the canvas zoom.
    if (!current.dragged) current.dragged = Math.hypot(event.clientX - current.client.x, event.clientY - current.client.y) >= 4;
    return current.dragged ? boundsAt(current.start, current.latest, current.origin) : null;
  }

  function finish(event: MouseEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current) return;
    const bounds = move(event);
    gesture.current = null;
    retainFrame?.(artboardId, false);
    if (current.dragged) setRect(null);
    if (!bounds) onPick?.(current.start);
    else if (bounds.width >= 1 && bounds.height >= 1) onRegion(bounds, current.start);
  }

  return (
    <div
      ref={surface}
      className="region-overlay"
      data-canvas-gesture=""
      data-comment-pick={onPick ? "" : undefined}
      data-region-gesture={rect ? "" : undefined}
      role="application"
      aria-label={onPick ? localized("Выберите элемент или выделите область для комментария") : localized("Выделите область макета указателем")}
      tabIndex={-1}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || event.buttons !== 1 || gesture.current) return;
        event.stopPropagation();
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        const client = { x: event.clientX, y: event.clientY };
        const bounds = event.currentTarget.getBoundingClientRect();
        const workspace = camera?.workspace.current;
        const origin = workspace && camera ? clientCanvasPoint(workspace, { x: bounds.left, y: bounds.top }, camera.store.get()) : null;
        gesture.current = { id: event.pointerId, start: pointAt(client, origin), origin, client, latest: client, dragged: false };
        retainFrame?.(artboardId, true);
      }}
      onPointerMove={(event) => {
        if (gesture.current?.id !== event.pointerId) return;
        if (!primaryHeld(event.buttons)) finish(event);
        else setRect(move(event));
      }}
      onPointerUp={(event) => {
        if (gesture.current?.id === event.pointerId && !primaryHeld(event.buttons)) finish(event);
      }}
      onMouseUp={(event) => { if (event.button === 0) finish(event); }}
      onLostPointerCapture={(event) => { if (gesture.current?.id === event.pointerId && !restorePrimaryCapture(event)) cancel(); }}
      onPointerCancel={(event) => { if (gesture.current?.id === event.pointerId) cancel(); }}
    >
      {rect && <div className="region-rect" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} />}
    </div>
  );
}
