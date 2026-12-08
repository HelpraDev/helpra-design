import { afterEach, expect, test, vi } from "vitest";
import { PreviewWheelSeries } from "../../src/ui/previewWheelSeries.js";

const wheel = { deltaX: 0, deltaY: -100, deltaMode: 0, ctrlKey: true, metaKey: false,
  clientX: 230, clientY: 100, screenX: 450, screenY: 220 } as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("only a fresh tracked sample can confirm the geometry for subsequent legacy wheels", () => {
  vi.stubGlobal("window", { devicePixelRatio: 1 });
  const now = vi.spyOn(performance, "now").mockReturnValue(20);
  const changedAt = performance.timeOrigin + 20;
  const series = new PreviewWheelSeries();
  series.geometryChanged(true);

  const first = { x: 230, y: 100 }, next = { x: 350, y: 100 };
  const apply = vi.fn();

  now.mockReturnValue(5020);
  series.zoom({ ...wheel, occurredAt: changedAt - 1, pointerSequence: 1 }, first, "preview", apply);
  expect(apply).not.toHaveBeenCalled();
  series.zoom(wheel, first, "preview", apply);
  series.zoom(wheel, next, "preview", apply);
  expect(apply.mock.calls).toEqual([[first], [next]]);

  apply.mockClear();
  series.zoom({ ...wheel, occurredAt: changedAt, pointerSequence: 1 }, next, "preview", apply);
  series.zoom(wheel, first, "other", apply);
  series.zoom(wheel, next, "other", apply);
  series.zoom(wheel, first, "preview", apply);
  series.zoom(wheel, next, "preview", apply);
  expect(apply.mock.calls).toEqual([[next], [first], [next], [first], [first]]);

  apply.mockClear();
  series.geometryChanged(true);
  series.zoom(wheel, first, "preview", apply);
  series.zoom(wheel, next, "preview", apply);
  expect(apply.mock.calls).toEqual([[first], [next]]);
});

test.each(["resize or blur", "window move", "DPR change"])("%s invalidates a calibrated legacy anchor", change => {
  const display = { screenX: 200, screenY: 40, devicePixelRatio: 1.25 };
  vi.stubGlobal("window", display);
  const series = new PreviewWheelSeries();
  series.calibrateHost({ clientX: 12, clientY: 140, screenX: 232, screenY: 260 });
  series.geometryChanged(true); // Panning preserves the window's screen-to-client conversion.
  const cursor = { x: 230, y: 100 }, stale = { x: 350, y: 100 };
  const apply = vi.fn();
  series.zoom(wheel, stale, "preview", apply);
  series.zoom(wheel, cursor, "preview", apply);
  series.zoom(wheel, stale, "preview", apply);
  expect(apply.mock.calls).toEqual([[stale], [cursor], [cursor]]);

  if (change === "window move") display.screenX += 100;
  else if (change === "DPR change") display.devicePixelRatio = 2;
  else series.geometryChanged(true, true);
  apply.mockClear();
  series.zoom(wheel, cursor, "preview", apply);
  series.zoom(wheel, stale, "preview", apply);
  expect(apply.mock.calls).toEqual([[cursor], [stale]]);
});
