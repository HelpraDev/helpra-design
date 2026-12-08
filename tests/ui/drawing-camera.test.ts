import { expect, test } from "vitest";
import { zoomAroundPoint } from "../../src/ui/camera.js";
import { freehandResume } from "../../src/ui/drawing/freehandNavigation.js";
import { shapePoints } from "../../src/ui/drawing/shapePoints.js";

test("a matched cursor move and camera pan keep freehand samples contiguous", () => {
  const previous = { x: 100, y: 90 };
  const screen = { x: 280, y: 250 };
  const camera = { x: 80, y: 70, zoom: 2 };
  expect(freehandResume(previous, screen, { x: 300, y: 260 }, camera)).toEqual({ kind: "continuous" });
});

test("zoom at the pen retains the existing freehand segment", () => {
  const previous = { x: 100, y: 90 };
  const screen = { x: 220, y: 210 };
  const zoomed = zoomAroundPoint({ x: 20, y: 30, zoom: 2 }, 3, screen);
  expect(freehandResume(previous, screen, { x: 230, y: 225 }, zoomed)).toEqual({ kind: "continuous" });
});

test("after wheel pan the pen waits for motion and resumes under the cursor with no connecting line", () => {
  const previous = { x: 100, y: 90 };
  const screen = { x: 220, y: 210 };
  const camera = { x: 20, y: -30, zoom: 2 };
  expect(freehandResume(previous, screen, screen, camera)).toEqual({ kind: "stationary" });
  expect(freehandResume(previous, screen, { x: 221, y: 211 }, camera)).toEqual({ kind: "stationary" });
  expect(freehandResume(previous, screen, { x: 223, y: 214 }, camera))
    .toEqual({ kind: "new-segment", start: { x: 100, y: 120 } });
});

test("the arrow tip follows the shape endpoint and snaps along with its shaft", () => {
  const start = { x: 0, y: 0 };
  const end = { x: 120, y: 45 };
  const points = shapePoints("arrow", start, end, false);
  expect(points[0]).toEqual(start);
  expect(points.at(-1)).toEqual(end);
  expect(new Set(points.map(({ x, y }) => `${x},${y}`)).size).toBe(4);
  expect(shapePoints("arrow", start, end, true).at(-1)).toEqual({ x: Math.hypot(end.x, end.y), y: 0 });
  expect(shapePoints("arrow", start, start, false)).toEqual([]);
});
