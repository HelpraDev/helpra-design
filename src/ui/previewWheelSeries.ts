import type { PreviewWheel } from "../contracts/render.js";
import { artboardZoomSettleMs } from "./useArtboardRenderZoom.js";

type Point = { x: number; y: number };
type HostScreen = { x: number; y: number; dpr: number; offset?: Point };
const hostAnchorTolerancePx = 4; // Allow integer wheel coordinates and device-pixel snapping.
type Sample = {
  channelId: string;
  dpr: number;
  arrival: number;
  sampled: number;
  point: Point;
  event: PreviewWheel;
};

// Native wheels report integer local coordinates, and the artboard snaps to the device grid.
function withinRounding(dx: number, dy: number) {
  return Math.abs(dx) <= 2 && Math.abs(dy) <= 2;
}

function stationarySample(previous: Sample, event: PreviewWheel, point: Point): PreviewWheel | undefined {
  const last = previous.event;
  if (last.pointerSequence !== event.pointerSequence) return;
  const sameScreen = (event.screenX !== 0 || event.screenY !== 0) && last.screenX === event.screenX && last.screenY === event.screenY;
  if (event.pointerSequence === undefined) return sameScreen ? event : undefined;
  // A stationary wheel can carry either current projected geometry or the previous local position.
  if (withinRounding(point.x - previous.point.x, point.y - previous.point.y) ||
      withinRounding(event.clientX - last.clientX, event.clientY - last.clientY)) return event;
  // Chromium may temporarily report the outer viewport coordinates inside an iframe.
  // Require both coordinate pairs to agree, and keep the last iframe-local sample for the next tick.
  if (sameScreen && withinRounding(event.clientX - previous.point.x, event.clientY - previous.point.y)) return last;
}

export class PreviewWheelSeries {
  private last?: Sample;
  private geometryChangedAt = 0;
  private legacyNeedsVerification = false;
  private readonly confirmedChannels = new Set<string>();
  private screen?: HostScreen;
  private applying = false;

  clear() { this.last = undefined; }

  private invalidate(mayHaveQueuedWheel: boolean) {
    this.clear();
    this.confirmedChannels.clear();
    this.legacyNeedsVerification ||= mayHaveQueuedWheel;
  }

  geometryChanged(mayHaveQueuedWheel: boolean, windowChanged = false) {
    if (this.applying) return;
    this.invalidate(mayHaveQueuedWheel);
    if (windowChanged) this.screen = undefined;
    this.geometryChangedAt = performance.timeOrigin + performance.now();
  }

  private hostScreen(): HostScreen {
    const { screenX: x, screenY: y, devicePixelRatio: dpr } = window;
    if (!this.screen || this.screen.x !== x || this.screen.y !== y || this.screen.dpr !== dpr) {
      if (this.screen) this.invalidate(true);
      this.screen = { x, y, dpr };
    }
    return this.screen;
  }

  calibrateHost(event: Pick<PointerEvent, "clientX" | "clientY" | "screenX" | "screenY">) {
    this.hostScreen().offset = { x: event.clientX - event.screenX, y: event.clientY - event.screenY };
  }

  zoom(event: PreviewWheel, point: Point, channelId: string, apply: (anchor: Point) => void) {
    const arrival = performance.now();
    const sampled = event.occurredAt ?? performance.timeOrigin + arrival;
    if (sampled < this.geometryChangedAt) return;
    const { dpr, offset } = this.hostScreen();
    if (this.legacyNeedsVerification && event.occurredAt !== undefined) this.confirmedChannels.add(channelId);
    const previous = this.last;
    const inSeries = previous?.channelId === channelId && previous.dpr === dpr &&
      arrival - previous.arrival <= artboardZoomSettleMs &&
      sampled >= previous.sampled && sampled - previous.sampled <= artboardZoomSettleMs;
    const stationary = inSeries ? stationarySample(previous, event, point) : undefined;
    const anchor = stationary && previous ? previous.point : point;
    this.applying = true;
    try {
      apply(anchor);
      // Only the first untimed sample of a burst needs to match the physical cursor.
      const canCache = stationary || !this.legacyNeedsVerification || this.confirmedChannels.has(channelId) ||
        (offset && (event.screenX !== 0 || event.screenY !== 0) &&
          Math.hypot(point.x - event.screenX - offset.x, point.y - event.screenY - offset.y) <= hostAnchorTolerancePx);
      this.last = canCache ? { channelId, dpr, arrival, sampled, event: stationary ?? event, point: anchor } : undefined;
    } finally {
      this.applying = false;
    }
  }
}
