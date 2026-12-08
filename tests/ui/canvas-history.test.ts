import { describe, expect, it } from "vitest";
import { CanvasHistory, type CanvasEdit } from "../../src/ui/canvasHistory.js";

const move: CanvasEdit = { kind: "move", boardId: "board", from: { x: 4, y: 20 }, to: { x: 24, y: -7 } };
const deletion: CanvasEdit = { kind: "delete", boardId: "board", operationId: "delete" };

describe("canvas history", () => {
  it("undoes deletion before movement and replays both in forward order", () => {
    const history = new CanvasHistory();
    history.remember(move);
    history.remember(deletion);
    for (const edit of [deletion, move]) {
      expect(history.peek("undo")).toBe(edit);
      history.transfer("undo");
    }
    expect(history.peek("undo")).toBeUndefined();
    for (const edit of [move, deletion]) {
      expect(history.peek("redo")).toBe(edit);
      history.transfer("redo");
    }
    expect(history.peek("redo")).toBeUndefined();
    expect(history.peek("undo")).toBe(deletion);
  });

  it("clears redo on a new edit and forgets a failed write from either stack", () => {
    const history = new CanvasHistory();
    history.remember(move);
    history.transfer("undo");
    history.remember(deletion);
    expect(history.peek("redo")).toBeUndefined();
    history.remember(move);
    history.forget(move);
    expect(history.peek("undo")).toBe(deletion);
    history.transfer("undo");
    history.forget(deletion);
    expect(history.peek("redo")).toBeUndefined();
  });
});
