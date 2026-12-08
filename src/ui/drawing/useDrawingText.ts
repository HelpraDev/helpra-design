import { useCallback, useRef, useState, type Dispatch } from "react";
import type { DrawingText } from "../../contracts/review.js";
import type { DrawingTextDraft, DrawingTextEditor } from "./DrawingText.js";
import type { DrawingHistoryAction } from "./drawingHistory.js";
import type { DraftDrawingItem } from "./drawingUtils.js";

type TextStyle = Pick<DrawingText, "colorToken" | "fontSize">;

export function useDrawingText(items: DraftDrawingItem[], dispatch: Dispatch<DrawingHistoryAction>) {
  const editorRef = useRef<DrawingTextEditor>(null);
  const [draft, setDraft] = useState<DrawingTextDraft | null>(null);
  const [selectedId, select] = useState<string | null>(null);
  const selected = items.find(item => "text" in item && item.id === selectedId);
  const label = selected && "text" in selected ? selected : undefined;

  const reset = useCallback(() => {
    select(null);
    setDraft(null);
  }, []);

  const finish = useCallback(() => editorRef.current?.finish() ?? false, []);

  function open(text: DrawingTextDraft) {
    select(text.id);
    setDraft(text);
  }

  function apply(text: DrawingText | null) {
    if (!draft) return;
    if (items.some(item => item.id === draft.id)) {
      dispatch({ type: "edit-text", id: draft.id, text });
    } else if (text) {
      dispatch({ type: "add-text", text });
    }
    if (!text) select(null);
    setDraft(null);
  }

  function setStyle(style: Partial<TextStyle>) {
    if (draft) {
      setDraft({ ...draft, ...style });
    } else if (label) {
      const fontSize = style.fontSize ?? label.fontSize;
      const width = Math.min(32768, label.width * fontSize / label.fontSize);
      dispatch({ type: "edit-text", id: label.id, text: { ...label, ...style, width } });
    }
  }

  function remove() {
    if (!label) return;
    dispatch({ type: "edit-text", id: label.id, text: null });
    select(null);
  }

  return { draft, label, editorRef, select, open, reset, finish, apply, setStyle, remove };
}
