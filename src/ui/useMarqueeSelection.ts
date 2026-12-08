import { useEffect, useEffectEvent, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Rect } from '../contracts/common.js';
import { MARQUEE_DRAG_SLOP, type PreviewMarquee } from '../contracts/render.js';
import { marqueeMembers, rectBetween, type Point } from './artboardSelectionGeometry.js';
import type { CameraStore } from './cameraStore.js';
import { clientCanvasPoint, pointerCanvasPoint } from './pointerCanvasPoint.js';
import type { SceneFrame } from './scene.js';

type MarqueePress = {
  pointerId: number;
  start: Point;
  existing: ReadonlySet<string>;
  moved: boolean;
  surface: HTMLDivElement;
  captured?: boolean;
  renderId?: string;
  previewStartedAt?: number;
  lastPreviewAt?: number;
  onClick?: () => void;
};

export function useMarqueeSelection({ enabled, cameraStore, frames, ids, onReplace }: {
  enabled: boolean;
  cameraStore: CameraStore;
  frames: readonly SceneFrame[];
  ids: ReadonlySet<string>;
  onReplace(ids: ReadonlySet<string>): void;
}) {
  const [pressed, setPressed] = useState(false);
  const [preview, setPreview] = useState<{ rect: Rect; ids: ReadonlySet<string> }>();
  const press = useRef<MarqueePress>(null);

  function cancel() {
    const started = press.current;
    if (!started) return false;
    press.current = null;
    if (started.captured && started.surface.hasPointerCapture(started.pointerId)) started.surface.releasePointerCapture(started.pointerId);
    setPressed(false);
    setPreview(undefined);
    return true;
  }

  const finishOutsideCanvas = useEffectEvent((event: PointerEvent) => {
    const started = press.current;
    if (started?.pointerId !== event.pointerId || event.composedPath().includes(started.surface)) return;
    finishPointer(started, event);
  });

  useEffect(() => {
    if (!enabled) cancel();
    function keyDown(event: KeyboardEvent) {
      if (event.key === 'Tab') { cancel(); return; }
      if (event.key !== 'Escape' || !cancel()) return;
      event.preventDefault();
      event.stopPropagation();
    }
    const finishOutside = (event: PointerEvent) => finishOutsideCanvas(event);
    window.addEventListener('blur', cancel);
    window.addEventListener('pointerup', finishOutside, true);
    window.addEventListener('pointercancel', finishOutside, true);
    document.addEventListener('keydown', keyDown, true);
    return () => {
      window.removeEventListener('blur', cancel);
      window.removeEventListener('pointerup', finishOutside, true);
      window.removeEventListener('pointercancel', finishOutside, true);
      document.removeEventListener('keydown', keyDown, true);
    };
  }, [enabled]);

  function start(event: ReactPointerEvent<HTMLDivElement>, onClick = () => onReplace(new Set())) {
    if (!enabled || event.button !== 0 || !event.isPrimary) return false;
    const target = event.currentTarget;
    press.current = { surface: target, captured: true, pointerId: event.pointerId, start: pointerCanvasPoint(event, cameraStore.get()),
      existing: event.shiftKey ? ids : new Set(), moved: false, onClick };
    target.focus({ preventScroll: true });
    target.setPointerCapture(event.pointerId);
    setPressed(true);
    event.preventDefault();
    return true;
  }

  function measure(started: MarqueePress, end: Point) {
    if (Math.hypot(end.x - started.start.x, end.y - started.start.y) * cameraStore.get().zoom > MARQUEE_DRAG_SLOP) started.moved = true;
    if (!started.moved) return;
    const rect = rectBetween(started.start, end);
    return { rect, ids: marqueeMembers(rect, frames, started.existing) };
  }

  function complete(started: MarqueePress, end: Point) {
    const result = measure(started, end);
    cancel();
    if (!result) started.onClick?.();
    else if (result.ids.size > 0) onReplace(result.ids);
  }

  function finishPointer(started: MarqueePress, event: PointerEvent) {
    if (event.type === 'pointerup' && event.button === 0) {
      complete(started, clientCanvasPoint(started.surface, { x: event.clientX, y: event.clientY }, cameraStore.get()));
    } else cancel();
  }

  function finish(event: ReactPointerEvent<HTMLDivElement>) {
    const started = press.current;
    if (started?.pointerId !== event.pointerId) return false;
    if (event.type === 'lostpointercapture' && (!started.captured || started.surface.hasPointerCapture(event.pointerId))) return false;
    finishPointer(started, event.nativeEvent);
    return true;
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const started = press.current;
    if (started?.pointerId !== event.pointerId) return;
    if (!(event.buttons & 1)) { cancel(); return; }
    const next = measure(started, pointerCanvasPoint(event, cameraStore.get()));
    if (!next) return;
    if (!started.captured) {
      event.currentTarget.setPointerCapture(event.pointerId);
      started.captured = true;
      setPressed(true);
    }
    setPreview(next);
  }

  function fromPreview(surface: HTMLDivElement, renderId: string, event: PreviewMarquee, clientPoint: Point) {
    const started = press.current;
    if (!enabled || (started && (!started.renderId || started.pointerId !== event.pointerId))) return false;
    if (event.phase === 'cancel') {
      // Local focus cancellation must match the original press even after a relayed move.
      if (started && (event.startedAt === undefined || (started.renderId === renderId && started.previewStartedAt === event.startedAt))) cancel();
      return false;
    }
    const at = event.occurredAt;
    // Mouse pointer IDs are reused and reports from separate previews can arrive out of order.
    if (at !== undefined && started?.lastPreviewAt !== undefined && at < started.lastPreviewAt) return false;
    if (event.phase === 'start') {
      cancel();
      press.current = { surface, renderId, pointerId: event.pointerId, start: clientCanvasPoint(surface, clientPoint, cameraStore.get()),
        previewStartedAt: at, lastPreviewAt: at,
        existing: event.shiftKey ? ids : new Set(), moved: false };
      return true;
    }
    if (!started || (started.renderId !== renderId && (at === undefined || started.lastPreviewAt === undefined))) return false;
    started.lastPreviewAt = at;
    const end = clientCanvasPoint(surface, clientPoint, cameraStore.get());
    if (event.phase === 'end') complete(started, end);
    else if (!started.captured) {
      const next = measure(started, end);
      if (next) {
        // Let the host take the rest of the gesture once the pointer leaves the preview hit area.
        setPressed(true);
        setPreview(next);
      }
    }
    return false;
  }

  return { pressed, preview, start, finish, move, fromPreview, cancelPreview: (renderId: string) => {
    if (press.current?.renderId === renderId) cancel();
  } };
}
