import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { DRAWING_TEXT_MAX_LENGTH, type DrawingText } from "../../contracts/review.js";
import { drawingTextContent, drawingTextStyle } from "../../review/drawing-text-style.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { historyShortcut } from "../historyShortcut.js";

export type DrawingTextDraft = Omit<DrawingText, "width">;
export type DrawingTextEditor = { finish: () => boolean };

export function DrawingTextInput({ draft, color, onFinish, editorRef }: {
  draft: DrawingTextDraft;
  color: string;
  onFinish: (label: DrawingText | null) => void;
  editorRef: Ref<DrawingTextEditor>;
}) {
  const { t } = useWorkbenchLanguage();
  const [text, setText] = useState(draft.text);
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLSpanElement>(null);
  const finished = useRef(false);
  const style = drawingTextStyle(draft);

  function finish() {
    const value = input.current?.value ?? "";
    if (finished.current) return Boolean(value.trim());
    finished.current = true;
    const width = mirror.current ? Number.parseFloat(getComputedStyle(mirror.current).width) : 0;
    const hasText = Boolean(value.trim());
    onFinish(hasText ? { ...draft, text: value, width: Math.min(32768, Math.max(1, width || 0)) } : null);
    return hasText;
  }

  useImperativeHandle(editorRef, () => ({ finish }));
  useLayoutEffect(() => {
    const field = input.current;
    field?.focus({ preventScroll: true });
    if (field) field.setSelectionRange(field.value.length, field.value.length);
  }, []);

  return <div className="drawing-text-editor" style={{ ...style, color }}>
    <span ref={mirror} className="drawing-text-mirror" data-empty={!text || undefined} aria-hidden="true">{drawingTextContent(text)}</span>
    <textarea
      ref={input}
      className="drawing-text-input"
      aria-label={t("toolDrawingText")}
      data-testid="drawing-text-input"
      maxLength={DRAWING_TEXT_MAX_LENGTH}
      style={{ caretColor: color }}
      defaultValue={draft.text}
      wrap="off"
      spellCheck={false}
      onInput={event => setText(event.currentTarget.value)}
      onPointerDown={event => { if (event.button === 0) event.stopPropagation(); }}
      onBlur={finish}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        const action = historyShortcut(event);
        if (action) {
          event.preventDefault();
          document.execCommand(action);
        } else if (event.key === "Escape" || (event.key === "Enter" && (event.ctrlKey || event.metaKey))) {
          event.preventDefault();
          finish();
        }
      }}
    />
  </div>;
}

export function DrawingTextMark({ label, color, draft, selected, onSelect }: {
  label: DrawingText;
  color: string;
  draft?: boolean;
  selected?: boolean;
  onSelect?: () => void;
}) {
  return <div
    className={`drawing-text-mark${selected ? " selected" : ""}`}
    style={{ ...drawingTextStyle(label), color }}
    data-draft-text-id={draft ? label.id : undefined}
    onClick={onSelect ? event => { event.stopPropagation(); onSelect(); } : undefined}
  >{drawingTextContent(label.text)}</div>;
}
