import type { Rect } from "../contracts/common.js";

export interface GuideLine {
  axis: "x" | "y";
  position: number;
  start: number;
  end: number;
}

export interface GapBadge {
  axis: "x" | "y";
  from: number;
  to: number;
  cross: number;
  distance: number;
}

export interface SmartSnapResult {
  x: number;
  y: number;
  lines: GuideLine[];
  gaps: GapBadge[];
}

export interface SmartSnapOptions {
  zoom: number;
  bypass?: boolean;
  lockAxisOrigin?: { x: number; y: number };
}

const DEFAULT_GAP_X = 80;
const DEFAULT_GAP_Y = 64;
const BASE_GRID_PX = 8;

function overlapRange(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return Math.min(aEnd, bEnd) - Math.max(aStart, bStart) > -40;
}

function collectExistingGaps(siblings: readonly Rect[], axis: "x" | "y"): number[] {
  const gaps = new Set<number>();
  const sorted = [...siblings].sort((a, b) => (axis === "x" ? a.x - b.x : a.y - b.y));
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    if (!a) continue;
    for (let j = i + 1; j < sorted.length; j += 1) {
      const b = sorted[j];
      if (!b) continue;
      if (axis === "x") {
        if (!overlapRange(a.y, a.y + a.height, b.y, b.y + b.height)) continue;
        const gap = Math.round(b.x - (a.x + a.width));
        if (gap >= 16 && gap <= 600) {
          gaps.add(gap);
          break;
        }
      } else {
        if (!overlapRange(a.x, a.x + a.width, b.x, b.x + b.width)) continue;
        const gap = Math.round(b.y - (a.y + a.height));
        if (gap >= 16 && gap <= 600) {
          gaps.add(gap);
          break;
        }
      }
    }
  }
  return [...gaps];
}

export function computeSmartSnap(
  raw: Rect,
  siblings: readonly Rect[],
  options: SmartSnapOptions,
): SmartSnapResult {
  let x = raw.x;
  let y = raw.y;

  if (options.lockAxisOrigin) {
    const dx = Math.abs(x - options.lockAxisOrigin.x);
    const dy = Math.abs(y - options.lockAxisOrigin.y);
    if (dx >= dy) y = options.lockAxisOrigin.y;
    else x = options.lockAxisOrigin.x;
  }

  if (options.bypass) {
    return { x: Math.round(x), y: Math.round(y), lines: [], gaps: [] };
  }

  if (!siblings.length) {
    return {
      x: Math.round(x / BASE_GRID_PX) * BASE_GRID_PX,
      y: Math.round(y / BASE_GRID_PX) * BASE_GRID_PX,
      lines: [],
      gaps: [],
    };
  }

  const threshold = Math.max(8, Math.min(28, 10 / Math.max(0.15, options.zoom)));
  const lines: GuideLine[] = [];
  const gaps: GapBadge[] = [];

  // 1. Snap X against sibling edges & centers (left, centerX, right)
  let bestDx = threshold + 1;
  let snappedX = x;
  let xGuide: GuideLine | null = null;
  const draftXPoints = [0, raw.width / 2, raw.width];

  for (const sib of siblings) {
    const sibPoints = [sib.x, sib.x + sib.width / 2, sib.x + sib.width];
    for (const dOff of draftXPoints) {
      const cur = x + dOff;
      for (const target of sibPoints) {
        const diff = Math.abs(cur - target);
        if (diff <= threshold && diff < bestDx) {
          bestDx = diff;
          snappedX = target - dOff;
          xGuide = {
            axis: "x",
            position: target,
            start: Math.min(y, sib.y) - 24,
            end: Math.max(y + raw.height, sib.y + sib.height) + 24,
          };
        }
      }
    }
  }

  // 2. Snap X against equal horizontal gaps (existing page gaps or default gap)
  const knownGapX = collectExistingGaps(siblings, "x");
  const candidateGapsX = knownGapX.length ? knownGapX : [DEFAULT_GAP_X];
  let bestGapXDist = bestDx;
  let xGapBadge: GapBadge | null = null;
  for (const sib of siblings) {
    if (!overlapRange(y, y + raw.height, sib.y, sib.y + sib.height)) continue;
    for (const gap of candidateGapsX) {
      const rightTarget = sib.x + sib.width + gap;
      const rightDiff = Math.abs(x - rightTarget);
      if (rightDiff <= threshold && rightDiff < bestGapXDist) {
        bestGapXDist = rightDiff;
        snappedX = rightTarget;
        xGuide = null;
        xGapBadge = {
          axis: "x",
          from: sib.x + sib.width,
          to: rightTarget,
          cross: (Math.max(y, sib.y) + Math.min(y + raw.height, sib.y + sib.height)) / 2,
          distance: gap,
        };
      }
      const leftTarget = sib.x - gap - raw.width;
      const leftDiff = Math.abs(x - leftTarget);
      if (leftDiff <= threshold && leftDiff < bestGapXDist) {
        bestGapXDist = leftDiff;
        snappedX = leftTarget;
        xGuide = null;
        xGapBadge = {
          axis: "x",
          from: leftTarget + raw.width,
          to: sib.x,
          cross: (Math.max(y, sib.y) + Math.min(y + raw.height, sib.y + sib.height)) / 2,
          distance: gap,
        };
      }
    }
  }

  x = Math.round(snappedX);
  if (xGuide) lines.push(xGuide);
  if (xGapBadge) gaps.push(xGapBadge);

  // 3. Snap Y against sibling edges & centers (top, centerY, bottom)
  let bestDy = threshold + 1;
  let snappedY = y;
  let yGuide: GuideLine | null = null;
  const draftYPoints = [0, raw.height / 2, raw.height];

  for (const sib of siblings) {
    const sibPoints = [sib.y, sib.y + sib.height / 2, sib.y + sib.height];
    for (const dOff of draftYPoints) {
      const cur = y + dOff;
      for (const target of sibPoints) {
        const diff = Math.abs(cur - target);
        if (diff <= threshold && diff < bestDy) {
          bestDy = diff;
          snappedY = target - dOff;
          yGuide = {
            axis: "y",
            position: target,
            start: Math.min(x, sib.x) - 24,
            end: Math.max(x + raw.width, sib.x + sib.width) + 24,
          };
        }
      }
    }
  }

  // 4. Snap Y against equal vertical gaps (existing page gaps or default gap)
  const knownGapY = collectExistingGaps(siblings, "y");
  const candidateGapsY = knownGapY.length ? knownGapY : [DEFAULT_GAP_Y];
  let bestGapYDist = bestDy;
  let yGapBadge: GapBadge | null = null;
  for (const sib of siblings) {
    if (!overlapRange(x, x + raw.width, sib.x, sib.x + sib.width)) continue;
    for (const gap of candidateGapsY) {
      const belowTarget = sib.y + sib.height + gap;
      const belowDiff = Math.abs(y - belowTarget);
      if (belowDiff <= threshold && belowDiff < bestGapYDist) {
        bestGapYDist = belowDiff;
        snappedY = belowTarget;
        yGuide = null;
        yGapBadge = {
          axis: "y",
          from: sib.y + sib.height,
          to: belowTarget,
          cross: (Math.max(x, sib.x) + Math.min(x + raw.width, sib.x + sib.width)) / 2,
          distance: gap,
        };
      }
      const aboveTarget = sib.y - gap - raw.height;
      const aboveDiff = Math.abs(y - aboveTarget);
      if (aboveDiff <= threshold && aboveDiff < bestGapYDist) {
        bestGapYDist = aboveDiff;
        snappedY = aboveTarget;
        yGuide = null;
        yGapBadge = {
          axis: "y",
          from: aboveTarget + raw.height,
          to: sib.y,
          cross: (Math.max(x, sib.x) + Math.min(x + raw.width, sib.x + sib.width)) / 2,
          distance: gap,
        };
      }
    }
  }

  y = Math.round(snappedY);
  if (yGuide) lines.push(yGuide);
  if (yGapBadge) gaps.push(yGapBadge);

  return { x, y, lines, gaps };
}
