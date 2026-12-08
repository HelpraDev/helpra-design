import type { DrawingPoint } from "../../contracts/review.js";

export type DrawingShape = "line" | "arrow" | "rectangle" | "ellipse";
export type DrawingTool = "freehand" | "text" | DrawingShape;

const angleStep = Math.PI / 4;
const ellipseSegments = 72;

function rectanglePoints(start: DrawingPoint, end: DrawingPoint): DrawingPoint[] {
  const corners = [start, { x: end.x, y: start.y }, end, { x: start.x, y: end.y }, start];
  return [...corners.slice(1).flatMap((corner, index) => {
    const previous = corners[index] ?? start;
    const dx = corner.x - previous.x;
    const dy = corner.y - previous.y;
    // The shared stroke renderer smooths between points. Keep its rounding close to each corner.
    const inset = Math.min(1 / Math.hypot(dx, dy), 1 / 3);
    return [
      previous,
      { x: previous.x + dx * inset, y: previous.y + dy * inset },
      { x: corner.x - dx * inset, y: corner.y - dy * inset },
    ];
  }), start];
}

function ellipsePoints(start: DrawingPoint, end: DrawingPoint): DrawingPoint[] {
  const rx = (end.x - start.x) / 2;
  const ry = (end.y - start.y) / 2;
  const cx = start.x + rx;
  const cy = start.y + ry;
  const points = Array.from({ length: ellipseSegments }, (_, index) => {
    const angle = index * 2 * Math.PI / ellipseSegments;
    return { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) };
  });
  return [...points, { x: end.x, y: cy }];
}

function arrowPoints(start: DrawingPoint, tip: DrawingPoint, angle: number, distance: number): DrawingPoint[] {
  const headLength = Math.min(24, distance / 3);
  const wing = (direction: number) => ({
    x: tip.x - headLength * Math.cos(direction),
    y: tip.y - headLength * Math.sin(direction),
  });
  const left = wing(angle + Math.PI / 6);
  const right = wing(angle - Math.PI / 6);
  // Repeating the corners preserves the tip and wings in the shared smoothing renderer.
  return [start, tip, tip, left, left, tip, tip, right, right, tip];
}

export function shapePoints(
  shape: DrawingShape, start: DrawingPoint, end: DrawingPoint, constrain: boolean,
): DrawingPoint[] {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) return [];
  if (shape === "line" || shape === "arrow") {
    const direction = Math.atan2(dy, dx);
    const angle = constrain ? Math.round(direction / angleStep) * angleStep : direction;
    const distance = Math.hypot(dx, dy);
    const tip = constrain ? { x: start.x + distance * Math.cos(angle), y: start.y + distance * Math.sin(angle) } : end;
    return shape === "line" ? [start, tip] : arrowPoints(start, tip, angle, distance);
  }
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  const corner = constrain
    ? { x: start.x + (dx < 0 ? -side : side), y: start.y + (dy < 0 ? -side : side) }
    : end;
  if (corner.x === start.x || corner.y === start.y) return [start, corner];
  return shape === "rectangle" ? rectanglePoints(start, corner) : ellipsePoints(start, corner);
}
