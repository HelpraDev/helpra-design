import { describe, expect, it } from "vitest";
import { drawingHistory, initialDrawingHistory, type DrawingHistoryAction } from "../../src/ui/drawing/drawingHistory.js";
import { historyShortcut } from "../../src/ui/historyShortcut.js";
import { shapePoints } from "../../src/ui/drawing/shapePoints.js";
import { eraseStrokes } from "../../src/ui/drawing/eraseStrokes.js";
import { createDrawingGeometrySchema, drawingTextBounds, type DrawingText } from "../../src/contracts/review.js";
import type { DraftDrawingItem, DraftStroke } from "../../src/ui/drawing/drawingUtils.js";

const line: DraftStroke = { id: "line", colorToken: "copper", width: 8,
  points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] };
const draw = (stroke: DraftStroke) => ({ type: "update", update: (strokes: DraftDrawingItem[]) => [...strokes, stroke] }) as const;

describe("drawing history", () => {
  it.each([false, true])("keeps only the second stroke in history when the first is acknowledged (undone before ack: %s)", undoBeforeAck => {
    const second = { ...line, id: "second" };
    const strokeA: DrawingHistoryAction[] = [{ type: "begin" }, draw(line), { type: "finish" }, { type: "clear-history" }];
    const submitted = strokeA.reduce(drawingHistory, initialDrawingHistory);
    // The composer closes while the request is pending, and drawing continues.
    const strokeB: DrawingHistoryAction[] = [{ type: "begin" }, draw(second), { type: "finish" }];
    const both = strokeB.reduce(drawingHistory, submitted);
    const beforeAck = undoBeforeAck ? drawingHistory(both, { type: "undo" }) : both;
    const acknowledged = drawingHistory(beforeAck, { type: "acknowledge", items: submitted.items });
    expect(acknowledged.items).toEqual(undoBeforeAck ? [] : [second]);
    const empty = undoBeforeAck ? acknowledged : drawingHistory(acknowledged, { type: "undo" });
    expect(empty.items).toEqual([]);
    expect(empty.past).toEqual([]);
    expect(drawingHistory(empty, { type: "redo" }).items).toEqual([second]);
  });

  it("keeps an active gesture but prunes its rollback snapshot", () => {
    const second = { ...line, id: "second" };
    const actions: DrawingHistoryAction[] = [{ type: "begin" }, draw(line), { type: "finish" }];
    const submitted = actions.reduce(drawingHistory, initialDrawingHistory);
    const gesture = draw(second);
    const inProgress = drawingHistory(drawingHistory(submitted, { type: "begin" }), gesture);
    const acknowledged = drawingHistory(inProgress, { type: "acknowledge", items: submitted.items });
    expect(acknowledged.items).toEqual([second]);
    expect(drawingHistory(acknowledged, { type: "cancel" }).items).toEqual([]);
    const finished = drawingHistory(acknowledged, { type: "finish" });
    expect(drawingHistory(finished, { type: "undo" }).items).toEqual([]);
  });

  it.each([false, true])("continues moving a label acknowledged mid-drag (crossing its origin: %s)", crossOrigin => {
    const label: DrawingText = { id: "label", text: "Held label", position: { x: 20, y: 30 }, colorToken: "copper", fontSize: 18, width: 80 };
    const initial: DrawingHistoryAction[] = [{ type: "add-text", text: label }, { type: "clear-history" }];
    const submitted = initial.reduce(drawingHistory, initialDrawingHistory);
    // The composer closes while saving. Pointer input starts an edit of the submitted label.
    const move = (x: number, y: number): DrawingHistoryAction => ({ type: "move-text", label, position: { x, y } });
    const firstDrag = drawingHistory(drawingHistory(submitted, { type: "begin" }), move(48, 40));
    const acknowledged = drawingHistory(firstDrag, { type: "acknowledge", items: submitted.items });
    expect(acknowledged.items).toEqual([{ ...label, position: { x: 48, y: 40 } }]);
    expect(drawingHistory(acknowledged, { type: "cancel" }).items).toEqual([]);
    const previous = crossOrigin ? drawingHistory(acknowledged, move(20, 30)) : acknowledged;
    if (crossOrigin) expect(previous.items).toEqual([]);
    const finalDrag = drawingHistory(previous, move(92, 54));
    const released = drawingHistory(finalDrag, { type: "finish" });
    expect(released.items).toEqual([{ ...label, position: { x: 92, y: 54 } }]);
    const undone = drawingHistory(released, { type: "undo" });
    expect(undone.items).toEqual([]);
    expect(undone.past).toEqual([]);
    expect(drawingHistory(undone, { type: "redo" }).items).toEqual(released.items);
  });

  it("adds a text label as one step and erases it during a sweep without splitting it", () => {
    const label: DrawingText = { id: "text", text: "Label", position: { x: 20, y: 30 }, colorToken: "blue", fontSize: 18, width: 50 };
    const history = drawingHistory(initialDrawingHistory, { type: "add-text", text: label });
    expect(drawingHistory(history, { type: "undo" }).items).toEqual([]);
    const edits: DrawingHistoryAction[] = [
      { type: "begin" },
      { type: "update", update: items => eraseStrokes(items, { x: -20, y: 40 }, { x: 100, y: 40 }, 8, "cut") },
      { type: "finish" },
    ];
    const erased = edits.reduce(drawingHistory, history);
    expect(erased.items).toEqual([]);
    const restored = drawingHistory(erased, { type: "undo" });
    expect(restored.items).toEqual([label]);
    expect(drawingHistory(restored, { type: "redo" }).items).toEqual([]);
  });

  it("records a multiline edit and deletion as separate steps and ignores an unchanged edit", () => {
    const text: DrawingText = { id: "label", text: "First\nSecond", position: { x: 5, y: 10 },
      colorToken: "blue", fontSize: 18, width: 72 };
    const created = drawingHistory(initialDrawingHistory, { type: "add-text", text });
    expect(drawingHistory(created, { type: "edit-text", id: text.id, text: { ...text } })).toBe(created);
    const editedText = { ...text, text: "First\nEdited", fontSize: 24, colorToken: "green" } as const;
    const edited = drawingHistory(created, { type: "edit-text", id: text.id, text: editedText });
    expect(drawingHistory(edited, { type: "undo" }).items).toEqual([text]);
    const deleted = drawingHistory(edited, { type: "edit-text", id: text.id, text: null });
    const undoDeletion = drawingHistory(deleted, { type: "undo" });
    expect(undoDeletion.items).toEqual([editedText]);
    expect(drawingHistory(undoDeletion, { type: "redo" }).items).toEqual([]);
  });

  it("commits each finished gesture once, including multiple updates from the eraser", () => {
    let history = drawingHistory(initialDrawingHistory, { type: "begin" });
    history = drawingHistory(history, draw(line));
    expect(drawingHistory(history, { type: "undo" })).toBe(history);
    history = drawingHistory(history, { type: "finish" });
    history = drawingHistory(history, { type: "begin" });
    const erase = (x: number) => ({
      type: "update",
      update: (strokes: DraftDrawingItem[]) => eraseStrokes(strokes, { x, y: -5 }, { x, y: 5 }, 8, "cut-" + x),
    } as const);
    history = drawingHistory(history, erase(45));
    history = drawingHistory(history, erase(55));
    history = drawingHistory(history, { type: "finish" });
    expect(history.items).toHaveLength(2);
    const erased = history.items;
    history = drawingHistory(history, { type: "undo" });
    expect(history.items).toEqual([line]);
    expect(drawingHistory(history, { type: "redo" }).items).toBe(erased);
    expect(drawingHistory(history, { type: "undo" }).items).toEqual([]);
  });

  it("preserves redo after a miss or cancelled gesture, and clears it after a new edit", () => {
    const stroke = { ...line, id: "second" };
    const edits: DrawingHistoryAction[] = [
      { type: "begin" }, draw(line), { type: "finish" },
      { type: "begin" }, draw(stroke), { type: "finish" }, { type: "undo" },
    ];
    let history = edits.reduce(drawingHistory, initialDrawingHistory);
    history = drawingHistory(history, { type: "begin" });
    history = drawingHistory(history, { type: "update",
      update: strokes => eraseStrokes(strokes, { x: 80, y: 100 }, { x: 90, y: 100 }, 8, "miss") });
    history = drawingHistory(history, { type: "finish" });
    expect(drawingHistory(history, { type: "redo" }).items).toEqual([line, stroke]);
    history = drawingHistory(history, { type: "begin" });
    history = drawingHistory(history, draw(stroke));
    history = drawingHistory(history, { type: "cancel" });
    expect(history.items).toEqual([line]);
    expect(drawingHistory(history, { type: "redo" }).items).toEqual([line, stroke]);
    const newStroke = { ...line, id: "replacement" };
    history = drawingHistory(history, { type: "begin" });
    history = drawingHistory(history, draw(newStroke));
    history = drawingHistory(history, { type: "finish" });
    expect(drawingHistory(history, { type: "redo" }).items).toEqual([line, newStroke]);
    history = drawingHistory(history, { type: "clear-history" });
    expect(drawingHistory(history, { type: "undo" }).items).toEqual([line, newStroke]);
    expect(drawingHistory(history, { type: "reset" }).items).toEqual([]);
  });

  it.each([
    [{ code: "KeyZ", key: "Я", ctrlKey: true }, "undo"],
    [{ code: "KeyY", key: "н", ctrlKey: true }, "redo"],
    [{ code: "KeyZ", key: "Я", metaKey: true, shiftKey: true }, "redo"],
    [{ code: "KeyY", key: "z", ctrlKey: true }, "redo"],
    [{ key: "Z", metaKey: true }, "undo"],
    [{ key: "Y", metaKey: true }, "redo"],
    [{ code: "KeyZ", key: "z" }, null],
    [{ code: "KeyY", key: "y", ctrlKey: true, altKey: true }, null],
  ])("recognizes undo and redo shortcut %o", (keys, action) => {
    expect(historyShortcut({ code: "", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...keys })).toBe(action);
  });
});

describe("saved drawing text", () => {
  const artboardId = "sketch";
  const viewport = { width: 400, height: 300 };
  const label: DrawingText = { id: "label", colorToken: "violet", position: { x: 350, y: 260 },
    fontSize: 32, width: 150, text: "Text on the edge" };
  const layer = { artboardId, viewport, strokes: [], texts: [label] };
  const drawing = { schemaVersion: 1, coordSpace: "artboard-px", pin: { artboardId, x: 400, y: 260 },
    bounds: { x: 350, y: 260, width: 50, height: 40 }, layers: [layer] };

  it("accepts text-only layers clipped at an edge, while reading old layers without texts", () => {
    expect(createDrawingGeometrySchema.parse(drawing).layers).toEqual([layer]);
    const legacy = { artboardId, viewport, strokes: [{ id: "old", colorToken: "blue",
      points: [{ x: 350, y: 260 }, { x: 380, y: 280 }] }] };
    const saved = createDrawingGeometrySchema.parse({ ...drawing, layers: [legacy] }).layers[0];
    expect(saved?.texts).toBeUndefined();
    expect(saved?.strokes[0]?.strokeWidth).toBe(3);
  });

  it("preserves indentation and newline geometry through persistence and second-line erasure", () => {
    const multiline = { ...label, position: { x: 20, y: 10 }, text: "  First\n\n  Third\n" };
    const bounds = drawingTextBounds(multiline);
    expect(bounds.height).toBeCloseTo(166.4);
    const saved = createDrawingGeometrySchema.parse({ ...drawing, pin: { artboardId, x: 20, y: 10 },
      bounds, layers: [{ ...layer, texts: [multiline] }] });
    expect(saved.layers[0]?.texts).toEqual([multiline]);
    const hit = { x: 30, y: 110 };
    expect(eraseStrokes([multiline], hit, hit, 2, "cut")).toEqual([]);
  });

  it("rejects empty layers, off-artboard origins, and text outside drawing bounds", () => {
    const parseLabels = (texts: DrawingText[]) => createDrawingGeometrySchema.safeParse({ ...drawing, layers: [{ ...layer, texts }] });
    expect(parseLabels([]).success).toBe(false);
    expect(parseLabels([{ ...label, position: { x: 400, y: 260 } }]).success).toBe(false);
    expect(parseLabels([{ ...label, position: { x: 345, y: 260 } }]).success).toBe(false);
  });
});

describe("shape geometry", () => {
  const start = { x: 0, y: 0 };
  const end = { x: -60, y: 40 };
  it("keeps a free line and snaps a constrained line to the closest 45° angle", () => {
    expect(shapePoints("line", start, end, false)).toEqual([start, end]);
    const tip = shapePoints("line", start, end, true).at(-1);
    expect(tip?.x).toBeLessThan(0);
    expect(tip?.y).toBeCloseTo(-(tip?.x ?? 0));
    expect(shapePoints("line", start, { x: 70, y: 4 }, true).at(-1)?.y).toBeCloseTo(0);
  });

  it.each(["rectangle", "ellipse"] as const)("closes and constrains a %s", shape => {
    for (const constrained of [false, true]) {
      const points = shapePoints(shape, start, end, constrained);
      expect(points.length).toBeGreaterThan(4);
      expect(points.at(-1)).toEqual(points[0]);
      expect(Math.min(...points.map(point => point.x))).toBeCloseTo(-60);
      expect(Math.max(...points.map(point => point.y))).toBeCloseTo(constrained ? 60 : 40);
    }
    expect(shapePoints(shape, start, start, false)).toEqual([]);
  });

  it.each(["line", "rectangle", "ellipse"] as const)("can partially erase a %s and restore it with undo", shape => {
    const stroke = { ...line, points: shapePoints(shape, { x: 0, y: 0 }, { x: 100, y: 80 }, false) };
    const history = drawingHistory(initialDrawingHistory, { type: "begin" });
    const added = drawingHistory(drawingHistory(history, draw(stroke)), { type: "finish" });
    const edits: DrawingHistoryAction[] = [
      { type: "begin" },
      { type: "update", update: (strokes: DraftDrawingItem[]) => eraseStrokes(strokes, { x: 50, y: -10 }, { x: 50, y: 41 }, 8, "cut-shape") },
      { type: "finish" },
    ];
    const erased = edits.reduce(drawingHistory, added);
    expect(erased.items).toHaveLength(2);
    const restored = drawingHistory(erased, { type: "undo" });
    expect(restored.items).toEqual([stroke]);
    expect(drawingHistory(restored, { type: "redo" }).items).toBe(erased.items);
  });
});
