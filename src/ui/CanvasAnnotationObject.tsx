import { localized } from "./localizedCopy.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { Rect } from "../contracts/common.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import { Button, Notice } from "./primitives.js";

type Controller = ReturnType<typeof useCanvasAnnotations>;
type Position = AnnotationValue["position"];
const keyboardSteps: Record<string, Position | undefined> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};
interface ObjectProps {
  pageId: string;
  id: string | null;
  value: AnnotationValue;
  offset: Position;
  zoom: number;
  enabled: boolean;
  selected: boolean;
  editing: boolean;
  orphan?: boolean;
  recovery?: boolean;
  controller: Controller;
  onMeasure: (key: string, pageId: string, rect: Rect | null) => void;
}

function MutationFeedback({ controller }: { controller: Controller }) {
  if (!controller.error) return null;
  return (
    <>
      <Notice error>{controller.error}</Notice>
      <Button
        disabled={controller.busy}
        onClick={() => void controller.refresh()}
      >
        {localized("Обновить проект")}</Button>
      <Button
        disabled={controller.busy || !controller.canRetry}
        onClick={() => void controller.retry()}
      >
        {controller.conflict
          ? localized("Применить к текущей версии")
          : localized("Повторить сохранение")}
      </Button>
    </>
  );
}

export function CanvasAnnotationObject({
  pageId,
  id,
  value,
  offset,
  zoom,
  enabled,
  selected,
  editing,
  orphan = false,
  recovery = false,
  controller,
  onMeasure,
}: ObjectProps) {
  const element = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [dragPosition, setDragPosition] = useState<Position | null>(null);
  const gesture = useRef<{
    pointerId: number;
    base: NonNullable<ReturnType<Controller["beginMove"]>>;
    start: Position;
    origin: Position;
    current: Position;
    zoom: number;
    moved: boolean;
  } | null>(null);
  const position = dragPosition ?? value.position;
  const latestPosition = useRef(position);
  latestPosition.current = position;
  const key = JSON.stringify([pageId, id]);
  const measure = useCallback(() => {
    if (element.current)
      onMeasure(key, pageId, {
        ...latestPosition.current,
        width: element.current.offsetWidth,
        height: element.current.offsetHeight,
      });
  }, [key, pageId, onMeasure]);
  useLayoutEffect(() => {
    const current = element.current;
    if (!current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(current);
    measure();
    return () => {
      observer.disconnect();
      onMeasure(key, pageId, null);
    };
  }, [measure, onMeasure, key, pageId]);
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input || !editing) return;
    input.style.height = "0px";
    input.style.height = `${input.scrollHeight}px`;
  }, [
    editing,
    value.text,
    value.width,
    value.fontSize,
    value.weight,
    value.italic,
  ]);
  useEffect(() => {
    if (editing) textarea.current?.focus({ preventScroll: true });
  }, [editing]);

  const cancelGesture = useCallback(() => {
    const active = gesture.current;
    gesture.current = null;
    setDragPosition(null);
    if (active && element.current?.hasPointerCapture(active.pointerId))
      element.current.releasePointerCapture(active.pointerId);
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && gesture.current) {
        event.preventDefault();
        cancelGesture();
      }
    };
    window.addEventListener("blur", cancelGesture);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("blur", cancelGesture);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [cancelGesture]);
  useEffect(() => {
    if (!enabled) cancelGesture();
  }, [enabled, cancelGesture]);

  function enterEdit() {
    if (controller.readOnly) return;
    if (id && controller.select(pageId, id)) controller.edit();
  }
  function moveByKey(event: ReactKeyboardEvent) {
    if (!id || !enabled || editing || controller.readOnly) return;
    const delta = event.shiftKey ? 10 : 1;
    const movement = keyboardSteps[event.key];
    if (!movement) return;
    event.preventDefault();
    event.stopPropagation();
    void controller.move(pageId, id, {
      x: value.position.x + movement.x * delta,
      y: value.position.y + movement.y * delta,
    });
  }

  return (
    <div
      ref={element}
      className={`canvas-annotation ${value.kind} ${selected ? "selected" : ""} ${editing ? "editing" : ""} ${dragPosition ? "moving" : ""}`}
      data-page-id={pageId}
      data-annotation-id={orphan ? undefined : (id ?? undefined)}
      data-kind={value.kind}
      data-annotation-draft={id ? undefined : "true"}
      data-annotation-orphan={orphan ? "true" : undefined}
      tabIndex={enabled && !editing ? 0 : -1}
      role="group"
      aria-label={`${value.kind === "note" ? localized("Заметка") : localized("Текст")}: ${value.text.slice(0, 100)}`}
      style={{
        left: offset.x + position.x,
        top: offset.y + position.y,
        width: value.width,
        fontSize: value.fontSize,
        fontWeight: value.weight,
        fontStyle: value.italic ? "italic" : "normal",
        color: value.textColor,
        background: value.kind === "note" ? value.noteFill : undefined,
        outlineWidth: selected ? 1 / zoom : undefined,
        padding: value.kind === "note" ? Math.min(16, value.width / 4) : 0,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !enabled || editing || !id || gesture.current)
          return;
        if (
          event.target instanceof Element &&
          event.target.closest("button, input, textarea")
        )
          return;
        event.stopPropagation();
        if (controller.readOnly) {
          controller.select(pageId, id);
          event.currentTarget.focus({ preventScroll: true });
          return;
        }
        const base = controller.beginMove(pageId, id);
        if (!base) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        gesture.current = {
          pointerId: event.pointerId,
          base,
          start: { x: event.clientX, y: event.clientY },
          origin: base.original.position,
          current: base.original.position,
          zoom,
          moved: false,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const active = gesture.current;
        if (!active || active.pointerId !== event.pointerId) return;
        if (!(event.buttons & 1)) {
          cancelGesture();
          return;
        }
        event.stopPropagation();
        const dx = event.clientX - active.start.x;
        const dy = event.clientY - active.start.y;
        active.current = {
          x: active.origin.x + dx / active.zoom,
          y: active.origin.y + dy / active.zoom,
        };
        active.moved ||= Math.hypot(dx, dy) >= 4;
        if (active.moved) setDragPosition(active.current);
      }}
      onPointerUp={(event) => {
        const active = gesture.current;
        if (!active || active.pointerId !== event.pointerId) return;
        event.stopPropagation();
        if (event.button !== 0) {
          cancelGesture();
          return;
        }
        gesture.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
        setDragPosition(null);
        if (active.moved && id)
          void controller.move(pageId, id, active.current, active.base);
      }}
      onPointerCancel={(event) => {
        if (gesture.current?.pointerId === event.pointerId) cancelGesture();
      }}
      onLostPointerCapture={(event) => {
        if (gesture.current?.pointerId === event.pointerId) cancelGesture();
      }}
      onDoubleClick={(event) => {
        if (enabled && !editing && event.button === 0) {
          event.stopPropagation();
          enterEdit();
        }
      }}
      onKeyDown={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest(
            "button, input, textarea, select, [contenteditable]",
          )
        )
          return;
        if (event.key === "Enter" && enabled) {
          event.preventDefault();
          event.stopPropagation();
          enterEdit();
        }
        moveByKey(event);
      }}
    >
      {editing ? (
        <form
          className="annotation-inline-editor"
          data-canvas-overlay=""
          onPointerDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              controller.cancel();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void controller.save();
          }}
        >
          <textarea
            ref={textarea}
            aria-label={localized("Редактировать текст")}
            value={value.text}
            rows={1}
            maxLength={20000}
            disabled={controller.busy}
            onChange={(event) => controller.patch({ text: event.target.value })}
          />
          <div
            className="annotation-object-actions"
            style={{ transform: `scale(${1 / zoom})`, marginTop: 8 / zoom }}
          >
            <Button type="submit" variant="primary" disabled={controller.busy}>
              {localized("Сохранить текст")}</Button>
            <Button disabled={controller.busy} onClick={controller.cancel}>
              {localized("Отменить редактирование")}</Button>
            {!id && <span role="status">{localized("Не сохранено")}</span>}
            {orphan && (
              <span role="status">
                {localized("Объект удалён из текущей версии. Черновик сохранён локально.")}</span>
            )}
            {recovery && (
              <span role="status">
                {localized("Положение страницы недоступно. Черновик показан без привязки к странице.")}</span>
            )}
            <MutationFeedback controller={controller} />
          </div>
        </form>
      ) : (
        <div className="annotation-content">
          {value.text}
          {value.text.endsWith("\n") && (
            <span className="annotation-trailing-line" aria-hidden="true" />
          )}
        </div>
      )}
      {selected && !editing && !controller.readOnly && (
        <div
          className="annotation-object-actions"
          style={{ transform: `scale(${1 / zoom})`, marginTop: 8 / zoom }}
          onPointerDown={(event) => {
            if (event.button === 0) event.stopPropagation();
          }}
        >
          <Button disabled={controller.busy || !enabled} onClick={enterEdit}>
            {localized("Изменить текст")}</Button>
          <Button
            icon="hand"
            aria-label={localized("Переместить объект стрелками")}
            disabled={controller.busy || !enabled}
            onKeyDown={moveByKey}
          />
          <MutationFeedback controller={controller} />
        </div>
      )}
    </div>
  );
}
