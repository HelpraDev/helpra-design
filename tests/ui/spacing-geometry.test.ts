import { describe, expect, test } from "vitest";
import { formatDistance, projectFigure, projectPoint, spacingFigure } from "../../src/ui/spacingGeometry.js";

describe("Alt spacing geometry", () => {
  test("a hovered parent produces signed inset guides from the child's center lines", () => {
    const figure = spacingFigure({
      relation: "parent",
      selectedRect: { x: 20, y: 30, width: 100, height: 40 },
      hoveredRect: { x: 0, y: 0, width: 200, height: 100 },
      insets: { top: 30, right: 80, bottom: 30, left: 20 },
    });
    expect(figure.guides).toEqual([
      { axis: "y", value: 30, from: { x: 70, y: 0 }, to: { x: 70, y: 30 } },
      { axis: "y", value: 30, from: { x: 70, y: 70 }, to: { x: 70, y: 100 } },
      { axis: "x", value: 20, from: { x: 0, y: 50 }, to: { x: 20, y: 50 } },
      { axis: "x", value: 80, from: { x: 120, y: 50 }, to: { x: 200, y: 50 } },
    ]);
    const overflowing = spacingFigure({
      relation: "parent",
      selectedRect: { x: -10, y: 0, width: 50, height: 10 },
      hoveredRect: { x: 0, y: 0, width: 100, height: 10 },
      insets: { top: 0, right: 60, bottom: 0, left: -10 },
    });
    // Zero distances draw nothing; negative insets keep their sign.
    expect(overflowing.guides.map((guide) => guide.value)).toEqual([-10, 60]);
  });

  test("siblings measure facing edges through the shared projection in either order", () => {
    const right = spacingFigure({
      relation: "sibling",
      selectedRect: { x: 200, y: 10, width: 50, height: 40 },
      hoveredRect: { x: 0, y: 30, width: 150, height: 40 },
      gapX: 50,
      gapY: 0,
    });
    expect(right.guides).toEqual([{ axis: "x", value: 50, from: { x: 150, y: 40 }, to: { x: 200, y: 40 } }]);
    const below = spacingFigure({
      relation: "sibling",
      selectedRect: { x: 0, y: 0, width: 40, height: 20 },
      hoveredRect: { x: 100, y: 52, width: 40, height: 20 },
      gapX: 60,
      gapY: 32,
    });
    // Disjoint projections fall back to the selected box's center.
    expect(below.guides).toEqual([
      { axis: "x", value: 60, from: { x: 40, y: 10 }, to: { x: 100, y: 10 } },
      { axis: "y", value: 32, from: { x: 20, y: 20 }, to: { x: 20, y: 52 } },
    ]);
  });

  test("projection subtracts preview scroll once and then applies the camera", () => {
    const projection = { frame: { x: 1000, y: 500 }, scroll: { x: 0, y: 300 }, camera: { x: 40, y: -20, zoom: 0.5 } };
    expect(projectPoint({ x: 100, y: 400 }, projection)).toEqual({ x: 40 + 1100 * 0.5, y: -20 + 600 * 0.5 });
    const figure = projectFigure(spacingFigure({
      relation: "sibling",
      selectedRect: { x: 0, y: 300, width: 100, height: 50 },
      hoveredRect: { x: 0, y: 400, width: 100, height: 50 },
      gapX: 0,
      gapY: 50,
    }), { ...projection, camera: { x: 0, y: 0, zoom: 2 } });
    expect(figure.selected).toEqual({ x: 2000, y: 1000, width: 200, height: 100 });
    expect(figure.guides[0]).toMatchObject({ value: 50, from: { x: 2100, y: 1100 }, to: { x: 2100, y: 1200 } });
  });

  test("labels keep logical pixels with at most one decimal", () => {
    expect(formatDistance(16)).toBe("16");
    expect(formatDistance(7.25)).toBe("7.3");
    expect(formatDistance(-4)).toBe("-4");
  });
});
