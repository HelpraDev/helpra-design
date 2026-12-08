import { browserUuid } from '../../shared/browser-uuid.js';
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type Dispatch, type MouseEvent, type PointerEvent } from "react";
import type { DrawingColorToken, DrawingPoint, DrawingText } from "../../contracts/review.js";
import type { Camera } from "../models.js";
import { viewportToCanvasPoint } from "../camera.js";
import { CanvasGestureContext, primaryHeld, restorePrimaryCapture, rightHeld } from "../canvasGesture.js";
import type { DrawingHistoryAction } from "./drawingHistory.js";
import { drawingFontSize, eraserRadiusForWidth, type DraftStroke } from "./drawingUtils.js";
import { eraseStrokes } from "./eraseStrokes.js";
import { shapePoints, type DrawingShape, type DrawingTool } from "./shapePoints.js";
import type { DrawingTextDraft } from "./DrawingText.js";
import { freehandResume, freehandSampleDistance } from "./freehandNavigation.js";

type ShapeGesture = { kind: DrawingShape; stroke: DraftStroke; start: DrawingPoint; screen: DrawingPoint; shift: boolean };
type TextGesture = { kind: "text"; label: DrawingText; start: DrawingPoint; moved: boolean };
type FreehandGesture = { kind: "freehand"; stroke: DraftStroke; screen: DrawingPoint; point: DrawingPoint };
type DrawingGesture = { pointerId: number; surface: HTMLDivElement } & (
  FreehandGesture | { kind: "erase"; lastScreen: DrawingPoint; camera: Camera } | ShapeGesture | TextGesture
);

export function useDrawingGesture({
  active, eraser, tool, color, width, dispatch, camera, labels, textDraft, onText, onSelectText, finishText,
}: {
  active: boolean;
  eraser: boolean;
  tool: DrawingTool;
  color: DrawingColorToken;
  width: number;
  dispatch: Dispatch<DrawingHistoryAction>;
  camera: Camera;
  labels: DrawingText[];
  textDraft: DrawingTextDraft | null;
  onText: (draft: DrawingTextDraft) => void;
  onSelectText: (label: DrawingText | null) => void;
  finishText: () => boolean;
}) {
  const gesture = useRef<DrawingGesture | null>(null);
  const readCamera = useContext(CanvasGestureContext)?.read;
  const pending = useRef<{ points: DrawingPoint[]; frame: number }>({ points: [], frame: 0 });
  const [eraserCursor, setEraserCursor] = useState<DrawingPoint | null>(null);
  const eraserRadius = eraserRadiusForWidth(width);

  useLayoutEffect(() => {
    const current = gesture.current;
    if (active && current && "shift" in current) updateShape(dispatch, current, camera);
  }, [active, camera, dispatch]);

  const updateConstraint = useEffectEvent((event: KeyboardEvent) => {
    const current = gesture.current;
    if (event.key === "Shift" && !event.repeat && current && "shift" in current) {
      current.shift = event.shiftKey;
      updateShape(dispatch, current, readCamera?.() ?? camera);
    }
  });

  useEffect(() => {
    if (!active) {
      gesture.current = null;
      setEraserCursor(null);
      return;
    }
    function cancel() {
      const current = gesture.current;
      if (!current) return;
      cancelGesture();
      if (current.surface.hasPointerCapture(current.pointerId)) current.surface.releasePointerCapture(current.pointerId);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || !gesture.current) return;
      event.preventDefault();
      cancel();
    }
    document.addEventListener("keydown", escape, true);
    document.addEventListener("keydown", updateConstraint);
    document.addEventListener("keyup", updateConstraint);
    window.addEventListener("blur", cancel);
    window.addEventListener("pagehide", cancel);
    return () => {
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("keydown", updateConstraint);
      document.removeEventListener("keyup", updateConstraint);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pagehide", cancel);
    };
  }, [active, dispatch]);
  useEffect(() => () => clearPoints(pending), [active]);

  function pointerPosition(event: MouseEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const screen = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (eraser) {
      const inside = screen.x >= 0 && screen.x < rect.width && screen.y >= 0 && screen.y < rect.height;
      setEraserCursor(inside ? screen : null);
    }
    return screen;
  }

  function sweepEraser(from: DrawingPoint, to: DrawingPoint, view: Camera) {
    const sweepId = `stroke-${browserUuid()}`;
    const start = viewportToCanvasPoint(from, view);
    const end = viewportToCanvasPoint(to, view);
    dispatch({ type: "update", update: strokes => eraseStrokes(strokes, start, end, eraserRadius / view.zoom, sweepId) });
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || rightHeld(event.buttons) || !active || gesture.current) return;
    event.preventDefault();
    event.stopPropagation();
    const { pointerId } = event;
    const surface = event.currentTarget;
    const screen = pointerPosition(event);
    const view = readCamera?.() ?? camera;
    const start = viewportToCanvasPoint(screen, view);
    const drawingTool = eraser ? "erase" : tool;
    if (drawingTool === "text") {
      const id = event.target instanceof Element ? event.target.closest("[data-draft-text-id]")?.getAttribute("data-draft-text-id") : null;
      const label = labels.find(item => item.id === id);
      if (textDraft) {
        finishText();
        if (!label) return;
      }
      if (label) {
        onSelectText(label);
        event.currentTarget.setPointerCapture(pointerId);
        gesture.current = { pointerId, surface, kind: "text", label, start, moved: false };
      } else {
        onText({ id: `text-${browserUuid()}`, position: start, colorToken: color, fontSize: drawingFontSize(width), text: "" });
      }
      return;
    }
    const focused = document.activeElement;
    if (focused instanceof HTMLElement &&
      (event.currentTarget.contains(focused) || focused.closest(".editor-toolbar"))) focused.blur();
    onSelectText(null);
    event.currentTarget.setPointerCapture(pointerId);
    dispatch({ type: "begin" });
    if (drawingTool === "erase") {
      gesture.current = { pointerId, surface, kind: "erase", lastScreen: screen, camera: view };
      sweepEraser(screen, screen, view);
      return;
    }
    const stroke = { id: `stroke-${browserUuid()}`, colorToken: color, width, points: [start] };
    if (drawingTool === "freehand") {
      gesture.current = { pointerId, surface, kind: drawingTool, stroke, screen, point: start };
      addStroke(stroke);
    } else {
      gesture.current = { pointerId, surface, kind: drawingTool, stroke, start, screen, shift: event.shiftKey };
    }
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!active || (current && current.pointerId !== event.pointerId)) return;
    if (!current) {
      if (eraser) pointerPosition(event);
      return;
    }
    if (!primaryHeld(event.buttons)) {
      finishGesture(current, event);
      return;
    }
    continueGesture(current, event);
  }

  function continueGesture(current: DrawingGesture, event: MouseEvent<HTMLDivElement>, finishing = false) {
    const screen = pointerPosition(event);
    const view = finishing || !rightHeld(event.buttons) ? readCamera?.() ?? camera : camera;
    const navigating = rightHeld(event.buttons) || event.button === 2;
    if (current.kind === "erase") {
      const { lastScreen } = current;
      if (!navigating && (screen.x !== lastScreen.x || screen.y !== lastScreen.y)) {
        sweepEraser(current.camera === view ? lastScreen : screen, screen, view);
      }
      current.lastScreen = screen;
      current.camera = view;
      return;
    }
    const point = viewportToCanvasPoint(screen, view);
    if (current.kind === "text") {
      if (!navigating) moveText(current, point, view);
    } else if (current.kind === "freehand") {
      if (navigating) current.screen = screen;
      else continueFreehand(current, event, screen, point, view);
    } else {
      current.screen = screen;
      current.shift = event.shiftKey;
      updateShape(dispatch, current, view);
    }
  }

  function addStroke(stroke: DraftStroke) {
    dispatch({ type: "update", update: strokes => [...strokes, stroke] });
  }

  function continueFreehand(current: FreehandGesture, event: MouseEvent<HTMLDivElement>, screen: DrawingPoint, point: DrawingPoint, view: Camera) {
    const resume = freehandResume(current.point, current.screen, screen, view);
    if (resume.kind === "stationary") return;
    if (resume.kind === "new-segment") {
      flushStroke(current.stroke.id, view);
      current.stroke = { ...current.stroke, id: `stroke-${browserUuid()}`, points: [resume.start] };
      addStroke(current.stroke);
    } else if (event.nativeEvent instanceof globalThis.PointerEvent) {
      const originX = event.clientX - screen.x, originY = event.clientY - screen.y;
      for (const sample of event.nativeEvent.getCoalescedEvents?.() ?? []) {
        pending.current.points.push(viewportToCanvasPoint({ x: sample.clientX - originX, y: sample.clientY - originY }, view));
      }
    }
    current.screen = screen;
    current.point = point;
    pending.current.points.push(point);
    const id = current.stroke.id;
    if (!pending.current.frame) pending.current.frame = requestAnimationFrame(() => flushStroke(id, view));
  }

  function moveText(current: TextGesture, point: DrawingPoint, view: Camera) {
    const { label, start } = current;
    const dx = point.x - start.x;
    const dy = point.y - start.y;
    if (!current.moved) {
      if (Math.hypot(dx, dy) * view.zoom < 3) return;
      current.moved = true;
      dispatch({ type: "begin" });
    }
    const position = { x: label.position.x + dx, y: label.position.y + dy };
    dispatch({ type: "move-text", label, position });
  }

  function flushStroke(id: string, view: Camera) {
    const { frame, points } = pending.current;
    cancelAnimationFrame(frame);
    pending.current = { frame: 0, points: [] };
    if (!points.length) return;
    const minDist = freehandSampleDistance(view);
    dispatch({
      type: "update",
      update: strokes => strokes.map(stroke => {
        if ("text" in stroke || stroke.id !== id) return stroke;
        let last = stroke.points.at(-1);
        const extra = [];
        for (const point of points) {
          if (last && Math.hypot(point.x - last.x, point.y - last.y) < minDist) continue;
          extra.push(point);
          last = point;
        }
        return extra.length ? { ...stroke, points: [...stroke.points, ...extra] } : stroke;
      }),
    });
  }

  function finishGesture(current: DrawingGesture, event: MouseEvent<HTMLDivElement>) {
    continueGesture(current, event, true);
    if (current.kind === "freehand") flushStroke(current.stroke.id, readCamera?.() ?? camera);
    gesture.current = null;
    if (current.kind === "text" && !current.moved) onText(current.label);
    else dispatch({ type: "finish" });
  }

  function cancelGesture() {
    clearPoints(pending);
    gesture.current = null;
    setEraserCursor(null);
    dispatch({ type: "cancel" });
  }

  return {
    eraserCursor,
    eraserRadius,
    pointerHandlers: {
      onPointerDown,
      onPointerEnter: onPointerMove,
      onPointerMove,
      onPointerLeave: () => setEraserCursor(null),
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
        const current = gesture.current;
        if (current?.pointerId === event.pointerId && !primaryHeld(event.buttons)) finishGesture(current, event);
      },
      onMouseUp: (event: MouseEvent<HTMLDivElement>) => {
        if (event.button === 0 && gesture.current) finishGesture(gesture.current, event);
      },
      onPointerCancel: (event: PointerEvent<HTMLDivElement>) => {
        if (gesture.current?.pointerId === event.pointerId) cancelGesture();
      },
      onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => {
        if (gesture.current?.pointerId === event.pointerId && !restorePrimaryCapture(event)) cancelGesture();
      },
    },
  };
}

function clearPoints(buffer: { current: { frame: number; points: DrawingPoint[] } }) {
  cancelAnimationFrame(buffer.current.frame);
  buffer.current = { frame: 0, points: [] };
}

function updateShape(dispatch: Dispatch<DrawingHistoryAction>, gesture: ShapeGesture, view: Camera) {
  const { kind, start, screen, stroke, shift } = gesture;
  const points = shapePoints(kind, start, viewportToCanvasPoint(screen, view), shift);
  dispatch({
    type: "update",
    update: (_strokes, beforeGesture) => points.length ? [...beforeGesture, { ...stroke, points }] : beforeGesture,
  });
}
