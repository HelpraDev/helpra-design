import type { DrawingPoint } from "../../contracts/review.js";
import { viewportToCanvasPoint, type Camera } from "../camera.js";

export const freehandSampleDistance = (camera: Camera) => 2.5 / Math.max(camera.zoom, 0.25);

export function freehandResume(
  previous: DrawingPoint, screen: DrawingPoint, nextScreen: DrawingPoint, camera: Camera,
): { kind: "continuous" } | { kind: "stationary" } | { kind: "new-segment"; start: DrawingPoint } {
  const start = viewportToCanvasPoint(screen, camera);
  const minDistance = freehandSampleDistance(camera);
  if (Math.hypot(previous.x - start.x, previous.y - start.y) < minDistance) return { kind: "continuous" };
  if (Math.hypot(screen.x - nextScreen.x, screen.y - nextScreen.y) < minDistance * camera.zoom) return { kind: "stationary" };
  // Resume under the pointer without drawing a line across the camera movement.
  return { kind: "new-segment", start };
}
