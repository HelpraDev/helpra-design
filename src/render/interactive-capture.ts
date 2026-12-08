import type { Page } from '@playwright/test';
import { DesignError } from '../contracts/common.js';
import type { CaptureComparison, CaptureInteractions, VisualDiff } from '../contracts/visual-replay.js';

export async function replayInteractions(page: Page, interactions: CaptureInteractions): Promise<void> {
  const viewport = page.viewportSize();
  if (!viewport) throw new DesignError('capture_unavailable', 'Pointer replay requires a fixed viewport');
  for (const [index, step] of interactions.entries()) {
    const points = step.kind === 'drag' ? [step.from, step.to] : [step.at];
    if (points.some(({ x, y }) => x >= viewport.width || y >= viewport.height)) {
      throw new DesignError('invalid_input', 'Pointer lies outside the capture viewport', { field: `interactions[${index}]`, expected: viewport });
    }
    if (step.kind === 'move') await page.mouse.move(step.at.x, step.at.y);
    if (step.kind === 'click') await page.mouse.click(step.at.x, step.at.y, { button: step.button });
    if (step.kind === 'drag') {
      await page.mouse.move(step.from.x, step.from.y);
      await page.mouse.down({ button: step.button });
      await page.mouse.move(step.to.x, step.to.y, { steps: step.steps ?? 12 });
      await page.mouse.up({ button: step.button });
    }
  }
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

export async function visualDiff(current: Uint8Array, baseline: Uint8Array, options: CaptureComparison, maximumPixels: number): Promise<{ diff: VisualDiff; mask?: Uint8Array }> {
  const { default: sharp } = await import('sharp');
  const decode = (image: Uint8Array) => sharp(image, { limitInputPixels: maximumPixels }).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const [a, b] = await Promise.all([decode(current), decode(baseline)]);
  const width = Math.min(a.info.width, b.info.width), height = Math.min(a.info.height, b.info.height);
  const overlap = width * height;
  const dimensionsMatch = a.info.width === b.info.width && a.info.height === b.info.height;
  let mask: Buffer | undefined;
  let differentPixels = a.info.width * a.info.height + b.info.width * b.info.height - 2 * overlap;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (a.data.readUInt32LE((y * a.info.width + x) * 4) === b.data.readUInt32LE((y * b.info.width + x) * 4)) continue;
      differentPixels++;
      if (dimensionsMatch) {
        mask ??= Buffer.alloc(overlap);
        mask[y * width + x] = 255;
      }
    }
  }
  return {
    diff: { baselineCaptureId: options.captureId, differentPixels, maxDifferentPixels: options.maxDifferentPixels,
      dimensionsMatch, passed: dimensionsMatch && differentPixels <= options.maxDifferentPixels },
    ...(mask ? { mask: await sharp(mask, { raw: { width, height, channels: 1 } }).toColourspace('b-w').png().toBuffer() } : {}),
  };
}
