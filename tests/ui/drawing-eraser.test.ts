import { describe, expect, it } from "vitest";
import { drawingStrokeSchema } from "../../src/contracts/review.js";
import { eraseStrokes } from "../../src/ui/drawing/eraseStrokes.js";
import type { DraftStroke } from "../../src/ui/drawing/drawingUtils.js";

const point = (x: number, y = 0) => ({ x, y });
const line: DraftStroke = { id: "line", colorToken: "blue", width: 4, points: [point(0), point(100)] };
const erase = (x: number) => eraseStrokes([line], point(x), point(x), 8, "sweep");

describe("drawing eraser", () => {
  it("cuts the middle at interpolated points, accounting for round caps", () => {
    const fragments = erase(50);
    expect(fragments.map(({ points, width, colorToken }) => ({ points, width, colorToken }))).toEqual([
      { points: [point(0), point(40)], width: 4, colorToken: "blue" },
      { points: [point(60), point(100)], width: 4, colorToken: "blue" },
    ]);
    expect(new Set(fragments.map(({ id }) => id)).size).toBe(2);
  });

  it("shortens the endpoint and keeps the remaining stroke continuous", () => {
    expect(erase(5)).toEqual([{ ...line, points: [point(15), point(100)] }]);
  });

  it("sweeps the capsule between moves even when both events miss the line", () => {
    const strokes = eraseStrokes([line], point(50, -100), point(50, 100), 8, "sweep");
    expect(strokes.map(stroke => stroke.points)).toEqual([[point(0), point(40)], [point(60), point(100)]]);
  });

  it("erases every affected stroke and discards degenerate remnants", () => {
    const shortLine = { ...line, points: [point(40), point(60), point(60)] };
    const dot = { ...line, id: "dot", points: [point(55)] };
    expect(eraseStrokes([shortLine, dot], point(50), point(50), 8, "sweep")).toEqual([]);
  });

  it("keeps untouched strokes by reference and preserves a tangent stroke", () => {
    const strokes = [line];
    expect(eraseStrokes(strokes, point(50, 10), point(50, 10), 8, "sweep")).toBe(strokes);
  });

  it("retains continuous pieces across vertices and creates no extra stroke at a cut vertex", () => {
    const folded = {
      ...line,
      points: [point(0), point(20), point(40), point(100), point(100, 30), point(0, 30)],
    };
    const strokes = eraseStrokes([folded], point(50, -20), point(50, 50), 8, "sweep");
    expect(strokes.map(stroke => stroke.points)).toEqual([
      [point(0), point(20), point(40)],
      [point(60), point(100), point(100, 30), point(60, 30)],
      [point(40, 30), point(0, 30)],
    ]);
  });

  it("reads old saved strokes without a width using the 3 px default", () => {
    const { id, colorToken, points } = line;
    expect(drawingStrokeSchema.parse({ id, colorToken, points }).strokeWidth).toBe(3);
  });
});
