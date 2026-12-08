import type { HistoryDirection } from "./canvasHistory.js";

type HistoryKeys = Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">;

export function historyShortcut(event: HistoryKeys): HistoryDirection | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  if (event.code === "KeyZ" || (!event.code && event.key.toLowerCase() === "z"))
    return event.shiftKey ? "redo" : "undo";
  if (event.code === "KeyY" || (!event.code && event.key.toLowerCase() === "y"))
    return event.shiftKey ? null : "redo";
  return null;
}
