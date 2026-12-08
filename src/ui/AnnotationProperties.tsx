import { Checkbox } from '@helpra/ui/primitives';
import { Input, Textarea } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import { useEffect, useRef, useState } from "react";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import { Button, Empty, Notice } from "./primitives.js";
import "./annotations.css";

type Controller = ReturnType<typeof useCanvasAnnotations>;

function NumberField({
  label,
  value,
  min,
  max,
  step = "any",
  reset,
  onChange,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number | "any";
  reset: Controller["draft"];
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (document.activeElement !== input.current) setText(String(value));
  }, [value, reset]);
  return (
    <label>
      {label}
      <Input containerClassName="design-inline-field"
        ref={input}
        type="number"
        value={text}
        min={min}
        max={max}
        step={step}
        required
        onChange={(event) => {
          setText(event.target.value);
          if (Number.isFinite(event.target.valueAsNumber))
            onChange(event.target.valueAsNumber);
        }}
      />
    </label>
  );
}

export function AnnotationProperties({
  controller,
}: {
  controller: Controller;
}) {
  const draft = controller.draft;
  if (!draft)
    return (
      <Empty title={localized("Выберите текст или заметку")}>
        {localized("Настройки выбранного объекта появятся здесь.")}</Empty>
    );
  return (
    <form
      className="annotation-properties"
      data-canvas-overlay=""
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget
            .querySelector<HTMLButtonElement>("[data-annotation-cancel]")
            ?.focus();
          controller.cancel();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void controller.save();
      }}
    >
      <h3>{draft.kind === "note" ? localized("Заметка") : localized("Текст")}</h3>
      <fieldset disabled={controller.busy}>
        <label>
          {localized("Текст объекта")}<Textarea containerClassName="design-inline-field"
            rows={5}
            value={draft.text}
            maxLength={20000}
            onChange={(event) => controller.patch({ text: event.target.value })}
          />
        </label>
        <div className="annotation-field-grid">
          <NumberField
            label="X"
            value={draft.position.x}
            reset={draft}
            onChange={(x) =>
              controller.patch({ position: { ...draft.position, x } })
            }
          />
          <NumberField
            label="Y"
            value={draft.position.y}
            reset={draft}
            onChange={(y) =>
              controller.patch({ position: { ...draft.position, y } })
            }
          />
        </div>
        <NumberField
          label={localized("Ширина")}
          value={draft.width}
          min={16}
          max={16384}
          reset={draft}
          onChange={(width) => controller.patch({ width })}
        />
        <div className="annotation-field-grid">
          <NumberField
            label={localized("Размер текста")}
            value={draft.fontSize}
            min={8}
            max={144}
            reset={draft}
            onChange={(fontSize) => controller.patch({ fontSize })}
          />
          <NumberField
            label={localized("Насыщенность")}
            value={draft.weight}
            min={100}
            max={900}
            step={1}
            reset={draft}
            onChange={(weight) => controller.patch({ weight })}
          />
        </div>
        <label className="annotation-checkbox">
          <Checkbox

            checked={draft.italic}
            onChange={(event) =>
              controller.patch({ italic: event.target.checked })
            }
          />
          {localized("Курсив")}</label>
        <label>
          {localized("Цвет текста")}<span className="annotation-color-field">
            <span aria-hidden="true" style={{ background: draft.textColor }} />
            <Input containerClassName="design-inline-field"
              type="text"
              value={draft.textColor}
              pattern="#[0-9a-fA-F]{6}"
              maxLength={7}
              required
              onChange={(event) =>
                controller.patch({ textColor: event.target.value })
              }
            />
          </span>
        </label>
        {draft.kind === "note" && (
          <label>
            {localized("Цвет заметки")}<span className="annotation-color-field">
              <span aria-hidden="true" style={{ background: draft.noteFill }} />
              <Input containerClassName="design-inline-field"
                type="text"
                value={draft.noteFill}
                pattern="#[0-9a-fA-F]{6}"
                maxLength={7}
                required
                onChange={(event) =>
                  controller.patch({ noteFill: event.target.value })
                }
              />
            </span>
          </label>
        )}
        <div className="annotation-property-actions">
          <Button type="submit" variant="primary" disabled={!controller.dirty}>
            {localized("Применить")}</Button>
          <Button data-annotation-cancel="" onClick={controller.cancel}>
            {localized("Отменить изменения")}</Button>
          <Button
            variant="ghost"
            disabled={!controller.selection}
            onClick={() => void controller.remove()}
          >
            {localized("Удалить объект")}</Button>
        </div>
      </fieldset>
      {controller.error && <Notice error>{controller.error}</Notice>}
      {controller.conflict && (
        <p className="muted">
          {localized("Повтор применит изменённые поля к текущей версии. Черновик не меняется при обновлении.")}</p>
      )}
      {controller.error && (
        <div className="annotation-property-actions">
          <Button onClick={() => void controller.refresh()}>
            {localized("Обновить проект")}</Button>
          <Button
            disabled={controller.busy || !controller.canRetry}
            onClick={() => void controller.retry()}
          >
            {controller.conflict
              ? localized("Применить к текущей версии")
              : localized("Повторить сохранение")}
          </Button>
        </div>
      )}
      {controller.busy && (
        <span className="muted" role="status">
          {localized("Сохраняем объект…")}</span>
      )}
    </form>
  );
}
