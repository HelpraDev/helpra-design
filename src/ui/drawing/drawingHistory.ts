import type { DrawingPoint, DrawingText } from "../../contracts/review.js";
import type { DraftDrawingItem } from "./drawingUtils.js";

type DrawingHistory = {
  items: DraftDrawingItem[];
  past: DraftDrawingItem[][];
  future: DraftDrawingItem[][];
  beforeGesture: DraftDrawingItem[] | null;
};

export type DrawingHistoryAction =
  | { type: "begin" | "finish" | "cancel" | "reset" | "clear-history" | "undo" | "redo" }
  | { type: "acknowledge"; items: readonly DraftDrawingItem[] }
  | { type: "add-text"; text: DrawingText }
  | { type: "edit-text"; id: string; text: DrawingText | null }
  | { type: "move-text"; label: DrawingText; position: DrawingPoint }
  | { type: "update"; update: (items: DraftDrawingItem[], beforeGesture: DraftDrawingItem[]) => DraftDrawingItem[] };

export const initialDrawingHistory: DrawingHistory = { items: [], past: [], future: [], beforeGesture: null };

function sameDrawing(a: DraftDrawingItem[], b: DraftDrawingItem[]) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function acknowledgeDrawing(history: DrawingHistory, items: readonly DraftDrawingItem[]): DrawingHistory {
  // Snapshots share immutable items. A later edit is a separate version, even when it keeps the same ID.
  const acknowledged = new Set(items);
  function prune(snapshot: DraftDrawingItem[]) {
    const remaining = snapshot.filter(item => !acknowledged.has(item));
    return remaining.length === snapshot.length ? snapshot : remaining;
  }
  const remaining = prune(history.items);
  const beforeGesture = history.beforeGesture && prune(history.beforeGesture);
  function pruneStack(stack: DraftDrawingItem[][]) {
    const steps: DraftDrawingItem[][] = [];
    let previous = beforeGesture ?? remaining;
    for (const snapshot of stack.toReversed()) {
      const step = prune(snapshot);
      if (sameDrawing(previous, step)) continue;
      steps.push(step);
      previous = step;
    }
    return steps.reverse();
  }
  return {
    items: beforeGesture && sameDrawing(remaining, beforeGesture) ? beforeGesture : remaining,
    beforeGesture,
    past: pruneStack(history.past),
    future: pruneStack(history.future),
  };
}

export function drawingHistory(history: DrawingHistory, action: DrawingHistoryAction): DrawingHistory {
  const { items, past, future, beforeGesture } = history;
  switch (action.type) {
    case "add-text":
      return beforeGesture ? history : { items: [...items, action.text], past: [...past, items], future: [], beforeGesture: null };
    case "edit-text": {
      if (beforeGesture) return history;
      const original = items.find(item => item.id === action.id);
      if (!original || !("text" in original)) return history;
      const text = action.text;
      if (text && original.text === text.text && original.fontSize === text.fontSize &&
        original.colorToken === text.colorToken && original.position.x === text.position.x &&
        original.position.y === text.position.y) return history;
      const updated = text ? items.map(item => item === original ? text : item) : items.filter(item => item !== original);
      return { items: updated, past: [...past, items], future: [], beforeGesture: null };
    }
    case "begin":
      return beforeGesture ? history : { ...history, beforeGesture: items };
    case "move-text": {
      if (!beforeGesture) return history;
      const { label, position } = action;
      if (label.position.x === position.x && label.position.y === position.y) return { ...history, items: beforeGesture };
      // A save can prune the start of the gesture while the pointer still owns the edit.
      const moved = { ...label, position };
      const index = items.findIndex(item => item.id === label.id);
      return { ...history, items: index < 0 ? [...items, moved] : items.with(index, moved) };
    }
    case "update":
      return beforeGesture ? { ...history, items: action.update(items, beforeGesture) } : history;
    case "finish":
      if (!beforeGesture) return history;
      if (items === beforeGesture) return { ...history, beforeGesture: null };
      return { items, past: [...past, beforeGesture], future: [], beforeGesture: null };
    case "cancel":
      return beforeGesture ? { ...history, items: beforeGesture, beforeGesture: null } : history;
    case "reset":
      return initialDrawingHistory;
    case "acknowledge":
      return acknowledgeDrawing(history, action.items);
    case "clear-history":
      return { ...initialDrawingHistory, items };
    case "undo": {
      const previous = past.at(-1);
      if (beforeGesture || !previous) return history;
      return { ...history, items: previous, past: past.slice(0, -1), future: [...future, items] };
    }
    case "redo": {
      const next = future.at(-1);
      if (beforeGesture || !next) return history;
      return { ...history, items: next, past: [...past, items], future: future.slice(0, -1) };
    }
  }
}
