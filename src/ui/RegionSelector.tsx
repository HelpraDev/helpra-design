import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import type { Rect } from "../contracts/common.js";

interface Point { x: number; y: number }
interface Props {
  viewport: { width: number; height: number };
  onPick?: (point: Point) => void;
  onRegion: (rect: Rect, start: Point) => void;
  onGestureEscape: (() => void) | undefined;
}

export function RegionSelector({ viewport, onPick, onRegion, onGestureEscape }: Props) {
  const surface = useRef<HTMLDivElement>(null);
  const gesture = useRef<{
    id: number;
    start: Point;
    client: Point;
    dragged: boolean;
  } | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);

  const cancel = useCallback(() => {
    const current = gesture.current;
    gesture.current = null;
    if (current && surface.current?.hasPointerCapture(current.id))
      surface.current.releasePointerCapture(current.id);
    setRect(null);
  }, []);

  useEffect(() => {
    window.addEventListener("blur", cancel);
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pagehide", cancel);
    };
  }, [cancel]);

  function pointAt(event: PointerEvent<HTMLDivElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(viewport.width, (event.clientX - bounds.left) * viewport.width / bounds.width)),
      y: Math.max(0, Math.min(viewport.height, (event.clientY - bounds.top) * viewport.height / bounds.height)),
    };
  }

  function boundsAt(event: PointerEvent<HTMLDivElement>): Rect | null {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return null;
    // Measure hand jitter in screen CSS pixels, independent of the canvas zoom.
    if (Math.hypot(event.clientX - current.client.x, event.clientY - current.client.y) >= 4)
      current.dragged = true;
    if (!current.dragged) return null;
    const end = pointAt(event);
    return {
      x: Math.min(current.start.x, end.x), y: Math.min(current.start.y, end.y),
      width: Math.abs(end.x - current.start.x), height: Math.abs(end.y - current.start.y),
    };
  }

  return (
    <div
      ref={surface}
      className="region-overlay"
      data-comment-pick={onPick ? "" : undefined}
      role="application"
      aria-label={onPick ? localized("Выберите элемент или выделите область для комментария") : localized("Выделите область макета указателем")}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || !gesture.current || !onGestureEscape)
          return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
        onGestureEscape();
      }}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || event.buttons !== 1 || gesture.current) return;
        event.stopPropagation();
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        gesture.current = { id: event.pointerId, start: pointAt(event), client: { x: event.clientX, y: event.clientY }, dragged: false };
      }}
      onPointerMove={(event) => {
        if (gesture.current?.id !== event.pointerId) return;
        if (event.buttons !== 1) { cancel(); return; }
        setRect(boundsAt(event));
      }}
      onPointerUp={(event) => {
        const current = gesture.current;
        if (!current || current.id !== event.pointerId) return;
        const bounds = boundsAt(event);
        cancel();
        if (event.button !== 0 || event.buttons !== 0) return;
        if (!bounds) onPick?.(current.start);
        else if (bounds.width >= 1 && bounds.height >= 1) onRegion(bounds, current.start);
      }}
      onLostPointerCapture={(event) => { if (gesture.current?.id === event.pointerId) cancel(); }}
      onPointerCancel={(event) => { if (gesture.current?.id === event.pointerId) cancel(); }}
    >
      {rect && <div className="region-rect" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} />}
    </div>
  );
}
