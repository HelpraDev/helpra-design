import { useCallback, useReducer, useRef, useState } from "react";
import { DEFAULT_DRAWING_STROKE_WIDTH, type DrawingColorToken } from "../contracts/review.js";
import type { DrawingTextDraft } from "./drawing/DrawingText.js";
import { drawingHistory, initialDrawingHistory } from "./drawing/drawingHistory.js";
import { drawingFontSize, drawingWidthForFontSize, type DraftDrawingItem } from "./drawing/drawingUtils.js";
import type { DrawingTool } from "./drawing/shapePoints.js";
import { useDrawingText } from "./drawing/useDrawingText.js";

export function useWorkbenchDrawing(cancelCommentAutoOpen: () => void) {
  const [pencilMode, setPencilMode] = useState(false);
  const [pencilEraser, setPencilEraser] = useState(false);
  const [pencilTool, setPencilTool] = useState<DrawingTool>("freehand");
  const [pencilColor, setPencilColor] = useState<DrawingColorToken>("copper");
  const [pencilWidth, setPencilWidth] = useState(DEFAULT_DRAWING_STROKE_WIDTH);
  const [{ items: pencilItems, beforeGesture, future: drawingRedo }, dispatchDrawing] = useReducer(drawingHistory, initialDrawingHistory);
  const drawingText = useDrawingText(pencilItems, dispatchDrawing);
  const { reset: resetDrawingText, finish: finishDrawingText } = drawingText;
  const styledText = pencilTool === "text" && !pencilEraser ? drawingText.draft ?? drawingText.label : undefined;
  const [pencilComposerOpen, setPencilComposerOpen] = useState(false);

  const exitPencilMode = useCallback(() => {
    setPencilMode(false);
    setPencilEraser(false);
    resetDrawingText();
    dispatchDrawing({ type: "reset" });
    setPencilComposerOpen(false);
  }, [resetDrawingText]);

  const closeDrawingComposer = useCallback(() => {
    cancelCommentAutoOpen();
    setPencilComposerOpen(false);
  }, [cancelCommentAutoOpen]);

  const confirmDrawing = useCallback(() => {
    if (beforeGesture || pencilComposerOpen) return;
    const hasText = finishDrawingText();
    if (!hasText && !pencilItems.length) return;
    dispatchDrawing({ type: "clear-history" });
    setPencilComposerOpen(true);
  }, [beforeGesture, pencilComposerOpen, pencilItems.length, finishDrawingText]);

  function openDrawingText(draft: DrawingTextDraft) {
    setPencilColor(draft.colorToken);
    setPencilWidth(drawingWidthForFontSize(draft.fontSize));
    drawingText.open(draft);
  }

  function toggleDrawingEraser() {
    finishDrawingText();
    drawingText.select(null);
    setPencilEraser(value => !value);
  }

  function changeDrawingColor(color: DrawingColorToken) {
    setPencilColor(color);
    if (!pencilEraser) drawingText.setStyle({ colorToken: color });
    setPencilEraser(false);
  }

  function changeDrawingWidth(width: number) {
    setPencilWidth(width);
    if (!pencilEraser) drawingText.setStyle({ fontSize: drawingFontSize(width) });
  }

  const selectTool = useCallback((tool: DrawingTool) => {
    setPencilMode(true);
    finishDrawingText();
    drawingText.select(null);
    setPencilTool(tool);
    setPencilEraser(false);
    setPencilComposerOpen(false);
  }, [drawingText.select, finishDrawingText]);

  const latestDrawing = useRef({ items: pencilItems, hasNewerDrawing: false });
  latestDrawing.current = { items: pencilItems, hasNewerDrawing: Boolean(beforeGesture || drawingText.draft || drawingRedo.length) };
  function canOpenSavedDrawing(items: DraftDrawingItem[]) {
    return latestDrawing.current.items === items && !latestDrawing.current.hasNewerDrawing;
  }
  function acknowledgeDrawing(items: DraftDrawingItem[]) {
    const current = latestDrawing.current;
    if (current.items === items && !current.hasNewerDrawing) exitPencilMode();
    else dispatchDrawing({ type: "acknowledge", items });
  }

  return {
    pencilMode, pencilEraser, pencilTool, pencilColor, pencilWidth, pencilItems, beforeGesture, drawingRedo,
    dispatchDrawing, drawingText, styledText, pencilComposerOpen, finishDrawingText,
    exitPencilMode, closeDrawingComposer, selectTool, confirmDrawing, openDrawingText, toggleDrawingEraser,
    changeDrawingColor, changeDrawingWidth, canOpenSavedDrawing, acknowledgeDrawing,
  };
}
