import { expect, test } from "vitest";
import { MAX_ZOOM, MIN_ZOOM, viewportToCanvasPoint, zoomAroundPoint, zoomByWheel } from "../../src/ui/camera.js";
import { wheelDeltaForZoom } from "./wheel-zoom.js";

const camera = { x: -22.5, y: 45.75, zoom: 1.25 };
const cursor = { x: 321.25, y: 187.5 };
const surfaceHeight = 800;

test.each([
  { input: "+0", deltaY: 0 },
  { input: "-0", deltaY: -0 },
  { input: "NaN", deltaY: NaN },
  { input: "+Infinity", deltaY: Infinity },
  { input: "-Infinity", deltaY: -Infinity },
])("wheel delta $input leaves the camera unchanged", ({ deltaY }) => {
  const before = { ...camera };
  const after = zoomByWheel(camera, deltaY, 0, surfaceHeight, cursor);
  expect(after).toBe(camera);
  expect(after).toEqual(before);
  expect(after.zoom / before.zoom).toBe(1);
});

test.each([
  { deltaY: 1, mode: 2, height: NaN },
  { deltaY: -1, mode: 2, height: Infinity },
  { deltaY: 1, mode: 2, height: 0 },
  { deltaY: Number.MAX_VALUE, mode: 1, height: surfaceHeight },
])("normalization of $deltaY in mode $mode at height $height leaves the camera unchanged", ({ deltaY, mode, height }) => {
  expect(zoomByWheel(camera, deltaY, mode, height, cursor)).toBe(camera);
});

test.each([
  { zoom: NaN, point: cursor },
  { zoom: Infinity, point: cursor },
  { zoom: -Infinity, point: cursor },
  { zoom: 2, point: { ...cursor, x: NaN } },
  { zoom: 2, point: { ...cursor, y: Infinity } },
])("point zoom with $zoom at $point leaves the camera unchanged on invalid input", ({ zoom, point }) => {
  expect(zoomAroundPoint(camera, zoom, point)).toBe(camera);
});

test.each([
  { deltaY: 100, mode: 0, logZoom: 0.092 },
  { deltaY: 120, mode: 0, logZoom: 0.095 },
  { deltaY: 1, mode: 1, logZoom: 0.084 },
  { deltaY: 3, mode: 1, logZoom: 0.089 },
])("one wheel tick is reciprocal for delta $deltaY in mode $mode", ({ deltaY, mode, logZoom }) => {
  const zoomIn = zoomByWheel(camera, -deltaY, mode, surfaceHeight, cursor);
  const zoomOut = zoomByWheel(camera, deltaY, mode, surfaceHeight, cursor);

  expect(zoomIn.zoom / camera.zoom).toBeCloseTo(Math.exp(logZoom), 12);
  expect(zoomOut.zoom / camera.zoom).toBeCloseTo(Math.exp(-logZoom), 12);
  const reversed = zoomByWheel(zoomIn, deltaY, mode, surfaceHeight, cursor);
  expect(reversed.zoom).toBeCloseTo(camera.zoom, 12);
  expect(reversed.x).toBeCloseTo(camera.x, 12);
  expect(reversed.y).toBeCloseTo(camera.y, 12);
});

test.each([1, 4.5, 8, 12])("pinch delta %s keeps its original proportional response", (deltaY) => {
  for (const direction of [-1, 1]) {
    const zoomed = zoomByWheel(camera, direction * deltaY, 0, surfaceHeight, cursor);
    expect(Math.log(zoomed.zoom / camera.zoom)).toBeCloseTo(-direction * deltaY * 0.006, 12);
  }
});

test("pinch magnitudes stay graded from fine movement up to wheel ticks", () => {
  const deltas = [12, 15, 16, 20, 25, 30, 35, 40, 45, 50, 65, 80, 99, 100, 110, 120];
  let previous = camera.zoom;
  for (const delta of deltas) {
    const zoom = zoomByWheel(camera, -delta, 0, surfaceHeight, cursor).zoom;
    expect(zoom).toBeGreaterThan(previous);
    previous = zoom;
  }
});

test.each([12, 16, 48, 100, 120, 200, 240, 300, 360])("wheel response is continuous and strictly graded at %s px", (knot) => {
  const epsilon = 1e-5;
  for (const direction of [-1, 1]) {
    const logZoomAt = (magnitude: number) =>
      Math.abs(Math.log(zoomByWheel(camera, direction * magnitude, 0, surfaceHeight, cursor).zoom / camera.zoom));
    const atKnot = logZoomAt(knot);
    const leftStep = atKnot - logZoomAt(knot - epsilon);
    const rightStep = logZoomAt(knot + epsilon) - atKnot;
    expect(leftStep).toBeGreaterThan(0);
    expect(rightStep).toBeGreaterThan(0);
    expect(leftStep).toBeLessThan(1e-7);
    expect(rightStep).toBeLessThan(1e-7);
  }
});

test.each([
  { tick: 100, count: 2 },
  { tick: 100, count: 3 },
  { tick: 120, count: 2 },
  { tick: 120, count: 3 },
])("$count coalesced $tick px ticks compound exactly", ({ tick, count }) => {
  for (const direction of [-1, 1]) {
    const single = zoomByWheel(camera, direction * tick, 0, surfaceHeight, cursor).zoom / camera.zoom;
    const coalesced = zoomByWheel(camera, direction * tick * count, 0, surfaceHeight, cursor);
    expect(coalesced.zoom / camera.zoom).toBeCloseTo(single ** count, 12);
  }
});

test("page deltas use the surface height in pixels", () => {
  expect(zoomByWheel(camera, 1, 2, surfaceHeight, cursor))
    .toEqual(zoomByWheel(camera, surfaceHeight, 0, surfaceHeight, cursor));
});

test.each([480, 720])("a %s px wheel delta follows the extrapolated slope", (magnitude) => {
  for (const direction of [-1, 1]) {
    const after = zoomByWheel(camera, direction * magnitude, 0, surfaceHeight, cursor);
    expect(after.zoom / camera.zoom).toBeCloseTo(Math.exp(-direction * magnitude * 0.285 / 360), 12);
  }
});

test.each([8.01, 0, NaN, Infinity, -Infinity])("wheel delta calibration rejects invalid target %s", (target) => {
  expect(() => wheelDeltaForZoom(camera.zoom, target)).toThrow(RangeError);
  expect(() => wheelDeltaForZoom(camera.zoom, target)).toThrow(/Target zoom/);
});

test.each([8.01, 0, NaN, Infinity, -Infinity])("wheel delta calibration rejects invalid starting zoom %s", (start) => {
  expect(() => wheelDeltaForZoom(start, camera.zoom)).toThrow(RangeError);
  expect(() => wheelDeltaForZoom(start, camera.zoom)).toThrow(/Starting zoom/);
});

test.each([
  { zoom: 1.25, deltaY: -100, expectedZoom: 1.25 * Math.exp(0.092) },
  { zoom: 7.9, deltaY: -120, expectedZoom: MAX_ZOOM },
  { zoom: 0.00105, deltaY: 120, expectedZoom: MIN_ZOOM },
])("wheel zoom keeps the cursor anchor fixed at zoom $expectedZoom", ({ zoom, deltaY, expectedZoom }) => {
  const before = { ...camera, zoom };
  const anchor = viewportToCanvasPoint(cursor, before);
  const after = zoomByWheel(before, deltaY, 0, surfaceHeight, cursor);
  const nextAnchor = viewportToCanvasPoint(cursor, after);

  expect(after.zoom).toBeCloseTo(expectedZoom, 12);
  expect(nextAnchor.x).toBeCloseTo(anchor.x, 9);
  expect(nextAnchor.y).toBeCloseTo(anchor.y, 9);
});
