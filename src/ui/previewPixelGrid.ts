import type { Viewport } from "../contracts/common.js";

const nearestScaleSearchSteps = 512;
const mediaQueryPrecision = 1 / 64;
const innerSizePrecision = 0.01;
const maximumDetailZoomDrift = 0.001;
const scaleRoundingMargin = 8;
const resolutionThresholds = [1, 1.5, 1.6, 2, 2.5, 3];
export const minimumDetailZoom = 0.5;

export function snapToDevicePixel(value: number, dpr: number): number {
  return Math.round(value * dpr) / dpr;
}

function isolatedFramePixels(physicalSize: number, dpr: number, inverseDpr: number): number {
  // Chromium rounds the scaled size to whole device-independent pixels,
  // then rounds up back to physical pixels. Both conversions use floats.
  const dipSize = Math.round(Math.fround(physicalSize * inverseDpr));
  return Math.ceil(Math.fround(dipSize * dpr));
}

function detailAxisBounds(size: number, effectiveDpr: number, minimumPrecision: number, guardInnerSize: boolean) {
  // A fractional display scale can round the isolated frame up. Leave room
  // for the half-pixel bias Chromium adds to innerWidth and innerHeight
  // above effective DPR 1, while keeping the integer display raster policy.
  const innerSizeBias = guardInnerSize && effectiveDpr > 1 ? 0.5 : 0;
  return {
    minimum: Math.ceil((size - minimumPrecision) * effectiveDpr),
    maximum: Math.ceil((size + 1 - mediaQueryPrecision) * effectiveDpr - innerSizeBias) - 1,
    current: Math.round(Math.fround(size * effectiveDpr)),
  };
}

export function detailPreviewLayout(viewport: Viewport, zoom: number, dpr: number) {
  const inverseDpr = Math.fround(1 / dpr);
  const densityAt = (layoutZoom: number) => Math.fround(Math.fround(layoutZoom) * dpr);
  const cameraDensity = densityAt(zoom);
  const belowNative = zoom < 1;
  const guardInnerSize = !Number.isInteger(dpr);
  const axisBounds = (size: number, density: number, guard = guardInnerSize, strictMinimum = false) => {
    const precision = belowNative && density < 1 ? innerSizePrecision : mediaQueryPrecision;
    return detailAxisBounds(size, density, strictMinimum ? 0 : precision, guard);
  };
  const candidate = (layoutZoom: number, guard = guardInnerSize, strictMinimum = false) => {
    const effectiveDpr = densityAt(layoutZoom);
    const fitAxis = (size: number) => {
      const { minimum, maximum, current } = axisBounds(size, effectiveDpr, guard, strictMinimum);
      const currentIsolated = isolatedFramePixels(current, dpr, inverseDpr);
      if (current >= minimum && current <= maximum && currentIsolated >= minimum && currentIsolated <= maximum) {
        return size;
      }
      // The OOPIF round trip can round a slightly smaller surface up to
      // the authored viewport. Allow that in subpixel and guarded fits.
      const first = effectiveDpr < 1 ? current - Math.ceil(dpr / 2) : Math.max(current, minimum);
      for (let pixels = first; pixels <= maximum; pixels++) {
        const isolatedPixels = isolatedFramePixels(pixels, dpr, inverseDpr);
        if (isolatedPixels >= minimum && isolatedPixels <= maximum) {
          return pixels === current ? size : pixels / effectiveDpr;
        }
      }
      // Tab zoom can expose the raw surface size. Keep its CSS minimum at detail zoom.
      if (guard && effectiveDpr >= 1 && (belowNative || first > minimum)) {
        const adjacent = first - 1;
        const isolatedPixels = isolatedFramePixels(adjacent, dpr, inverseDpr);
        if (isolatedPixels >= minimum && isolatedPixels <= maximum) {
          return adjacent === current ? size : adjacent / effectiveDpr;
        }
      }
    };
    const width = fitAxis(viewport.width);
    const height = fitAxis(viewport.height);
    if (width !== undefined && height !== undefined) return { size: { width, height }, zoom: layoutZoom };
  };
  const exact = candidate(zoom);
  if (exact) return exact;

  const coversMinimums = [viewport.width, viewport.height].every(size => {
    const { minimum, current } = axisBounds(size, cameraDensity);
    return isolatedFramePixels(current, dpr, inverseDpr) >= minimum;
  });

  // Positive float32 zoom values have the same order as their unsigned bits.
  const bits = new DataView(new ArrayBuffer(4));
  const rankOf = (value: number) => {
    bits.setFloat32(0, value);
    return bits.getUint32(0);
  };
  const zoomAt = (rank: number) => {
    bits.setUint32(0, rank);
    return bits.getFloat32(0);
  };
  const densityRank = (rank: number) => densityAt(zoomAt(rank));
  const cameraRank = rankOf(zoom);
  const upperThreshold = resolutionThresholds.find(threshold => threshold > cameraDensity) ?? Infinity;
  const lowerThreshold = resolutionThresholds.findLast(threshold => threshold <= cameraDensity) ?? 0;
  const firstRankAtDensity = (first: number, last: number, threshold: number) => {
    let low = first;
    let high = last + 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (densityRank(mid) < threshold) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  // At subpixel densities the two axes can need different rounding directions.
  // Give both axes room to find a shared scale within a few physical pixels.
  const longestAxis = Math.max(viewport.width, viewport.height);
  const maximumRecoveryDrift = zoom * 0.01;
  const viewportRecoveryDrift = Math.min(maximumRecoveryDrift, 3 / (longestAxis * dpr));
  const searchDrift = Math.max(zoom * maximumDetailZoomDrift, belowNative ? viewportRecoveryDrift : 0);
  // Preserve the native raster near 50% only when neither axis rounds inward.
  const drift = belowNative && coversMinimums
    ? Math.min(searchDrift, Math.max(0, zoom - minimumDetailZoom) * 0.01)
    : searchDrift;
  const boundsSum = (rank: number, guard: boolean, strictMinimum: boolean) => {
    const density = densityRank(rank);
    const width = axisBounds(viewport.width, density, guard, strictMinimum);
    const height = axisBounds(viewport.height, density, guard, strictMinimum);
    return width.minimum + width.maximum + width.current + height.minimum + height.maximum + height.current;
  };
  const findLayout = (allowedDrift: number, guard = guardInnerSize, strictMinimum = !belowNative) => {
    if (allowedDrift === 0) return;
    const firstZoom = belowNative ? zoom - allowedDrift : Math.max(1, zoom - allowedDrift);
    const lastZoom = belowNative ? Math.min(1, zoom + allowedDrift) : zoom + allowedDrift;
    const first = rankOf(firstZoom);
    const last = rankOf(lastZoom);
    let firstRank = zoomAt(first) < firstZoom || zoomAt(first) === 1 ? first + 1 : first;
    let lastRank = zoomAt(last) > lastZoom || (belowNative && zoomAt(last) === 1) ? last - 1 : last;
    // A raster may move within the camera's resolution band. Keeping it in
    // that band gives each common min-resolution query one crossing.
    if (densityRank(firstRank) < lowerThreshold) {
      firstRank = firstRankAtDensity(firstRank, lastRank, lowerThreshold);
    }
    if (densityRank(lastRank) >= upperThreshold) {
      lastRank = firstRankAtDensity(firstRank, lastRank, upperThreshold) - 1;
    }
    let best: ReturnType<typeof candidate>;
    for (let start = firstRank; start <= lastRank;) {
      // Every bound is monotone, so an unchanged sum means both pixel ranges
      // are unchanged. One representative covers the entire interval.
      const bounds = boundsSum(start, guard, strictMinimum);
      let end = start;
      let high = lastRank;
      while (end < high) {
        const mid = Math.ceil((end + high) / 2);
        if (boundsSum(mid, guard, strictMinimum) === bounds) end = mid;
        else high = mid - 1;
      }
      // Leave room for the CSS zoom, DPR multiplication and inverse scale to
      // round independently. Keep the interval center when it is narrower.
      const margin = Math.min(scaleRoundingMargin, Math.floor((end - start) / 2));
      const scale = zoomAt(Math.max(start + margin, Math.min(cameraRank, end - margin)));
      const layout = candidate(scale, guard, strictMinimum);
      if (layout) {
        if (!best || Math.abs(layout.zoom - zoom) < Math.abs(best.zoom - zoom)) best = layout;
        if (layout.zoom >= zoom) break;
      }
      start = end + 1;
    }
    return best;
  };
  const closest = findLayout(drift);
  if (closest) return closest;

  if (!belowNative) {
    // Chromium's media queries can match the authored minimum just below
    // the exact CSS size. Keep the integer viewport guard on the retry.
    const recoveryDrift = Math.max(drift, viewportRecoveryDrift);
    const cssFit = findLayout(recoveryDrift, guardInnerSize, false) ?? (guardInnerSize
      ? candidate(zoom, false) ?? findLayout(drift, false) ?? findLayout(recoveryDrift, false, false)
      : undefined);
    if (cssFit) return cssFit;
  }

  if (belowNative) {
    // Long artboards can move several pixels before the shorter axis reaches
    // its next device-independent pixel. Search both axes within that budget.
    const shortestAxis = Math.min(viewport.width, viewport.height);
    const onePhysicalPixel = 1 / (longestAxis * dpr);
    const nearOverview = coversMinimums && zoom - minimumDetailZoom < onePhysicalPixel;
    const recoveryDrift = Math.min(maximumRecoveryDrift, nearOverview ? 2 * onePhysicalPixel : 1 / shortestAxis);
    if (recoveryDrift > drift) {
      const recovered = findLayout(recoveryDrift);
      if (recovered) return recovered;
    }
    // If the integer getters and CSS have no shared fit, preserve the authored
    // CSS breakpoints. Both searches use the same near-camera density budget.
    const maximumDrift = Math.max(drift, recoveryDrift);
    if (guardInnerSize && densityAt(zoom + maximumDrift) > 1) {
      const cssFit = candidate(zoom, false) ?? findLayout(maximumDrift, false);
      if (cssFit) return cssFit;
    }
    const nearResolutionThreshold = densityAt(zoom - maximumDrift) < lowerThreshold
      || densityAt(zoom + maximumDrift) >= upperThreshold;
    if (!nearOverview && nearResolutionThreshold && maximumDrift < maximumRecoveryDrift) {
      // Clipping the search to a resolution band can leave only one usable
      // direction. Use the rest of the density budget before giving up.
      const recovered = findLayout(maximumRecoveryDrift)
        ?? (guardInnerSize ? findLayout(maximumRecoveryDrift, false) : undefined);
      if (recovered) return recovered;
    }
  }
  // A grid may be too coarse to represent both axes at this density.
  return { size: viewport, zoom };
}

function commonDivisor(width: number, height: number): number {
  while (height > 0) [width, height] = [height, width % height];
  return width;
}

export function previewLayoutZoom({ width, height }: Viewport, zoom: number, dpr: number): number {
  if (zoom >= 1) return 1;
  const divisor = commonDivisor(width, height);
  const stepsPerZoom = divisor * dpr;
  const inverseDpr = Math.fround(1 / dpr);
  const maximum = Math.floor(stepsPerZoom);
  const nearest = Math.min(maximum, Math.max(1, Math.round(zoom * stepsPerZoom)));
  const keepsViewport = (step: number) => {
    const keepsAxis = (size: number) => {
      const physicalSize = size / divisor * step;
      return isolatedFramePixels(physicalSize, dpr, inverseDpr) === physicalSize;
    };
    return step > 0 && step <= maximum && keepsAxis(width) && keepsAxis(height);
  };
  const maxOffset = Math.min(nearestScaleSearchSteps, Math.max(nearest - 1, maximum - nearest));
  for (let offset = 0; offset <= maxOffset; offset++) {
    if (keepsViewport(nearest - offset)) return (nearest - offset) / stepsPerZoom;
    if (offset && keepsViewport(nearest + offset)) return (nearest + offset) / stepsPerZoom;
  }
  // Keep the browser's native viewport and display density when no scaled
  // layout preserves the declared size. The compositor applies the fit.
  return 1;
}

export function observeSurfacePixelGrid(
  element: HTMLElement,
  onChange: (bounds: DOMRectReadOnly, dpr: number) => void,
): () => void {
  let resolution: MediaQueryList | undefined;
  const measure = () => {
    const dpr = window.devicePixelRatio;
    if (!resolution?.matches) {
      resolution?.removeEventListener("change", measure);
      resolution = matchMedia(`(resolution: ${dpr}dppx)`);
      resolution.addEventListener("change", measure);
    }
    onChange(element.getBoundingClientRect(), dpr);
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  window.addEventListener("resize", measure);
  return () => {
    resolution?.removeEventListener("change", measure);
    observer.disconnect();
    window.removeEventListener("resize", measure);
  };
}
