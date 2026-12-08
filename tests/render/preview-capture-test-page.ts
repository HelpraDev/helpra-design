import type { Frame, Page } from 'playwright';
import sharp from 'sharp';
import { expect } from 'vitest';
import type { Rect } from '../../src/contracts/common.js';
import { captureStylesheetRules } from '../../src/render/runtime-capture-styles.js';
import { cssComponents } from '../../src/render/runtime-css-values.js';
import { capturePreviewPng } from '../../src/render/runtime-preview-capture.js';
import { trackPreviewTopLayer } from '../../src/render/runtime-capture-channel.js';
import { createCaptureCssSyntax } from '../../src/render/runtime-capture-css-syntax.js';
import { createCaptureSvg } from '../../src/render/runtime-capture-svg.js';
import { createCaptureProgress } from '../../src/render/runtime-capture-progress.js';
import { createCaptureInlineLayout } from '../../src/render/runtime-capture-inline-layout.js';
import { previewCaptureCrop } from '../../src/render/preview-capture-geometry.js';
import { CAPTURE_CSS_BUDGET } from '../../src/render/capture-css-budget.js';

export async function installCapture(page: Page | Frame) {
  await page.addScriptTag({
    content: `
      const __name = (fn) => fn;
      const syntax = (${createCaptureCssSyntax.toString()})();
      const makeSvg = ${createCaptureSvg.toString()};
      const makeProgress = ${createCaptureProgress.toString()};
      const makeInlineLayout = ${createCaptureInlineLayout.toString()};
      const collect = ${captureStylesheetRules.toString()};
      const components = ${cssComponents.toString()};
      const capturePng = ${capturePreviewPng.toString()};
      const planCrop = ${previewCaptureCrop.toString()};
      const trackTopLayer = ${trackPreviewTopLayer.toString()};
      const topLayerOrder = trackTopLayer();
      const budget = ${JSON.stringify(CAPTURE_CSS_BUDGET)};
      async function stylesheet(sources = {}, limits = budget) {
        const progress = document.querySelector('progress');
        const copies = new Map([[progress, progress.cloneNode()]]);
        const contexts = [...document.querySelectorAll('*')].map(node => [node, node.cloneNode()]);
        return (await Promise.all(collect(copies, contexts, sources, components,
          async (css) => css, async (css, base) => base + ' ' + css, limits, syntax, makeProgress))).join('\\n');
      }
      async function png(linkedStyles = {}, rect = { x: 0, y: 0, width: 360, height: 160 }) {
        const blob = await capturePng(rect, 2,
          planCrop, { fonts: {}, linkedStyles }, new AbortController().signal, collect, components, budget, topLayerOrder, syntax, makeSvg, makeProgress, makeInlineLayout);
        return [...new Uint8Array(await blob.arrayBuffer())];
      }
    `,
  });
}

export async function expectCapturedPixels(page: Page, samples: { x: number; y: number; rgb: number[] }[], clip?: Rect) {
  const pixels = async (png: Buffer) => {
    const frame = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return samples.map(({ x, y }) => {
      const offset = (y * 2 * frame.info.width + x * 2) * 3;
      return [...frame.data.subarray(offset, offset + 3)];
    });
  };
  const live = await pixels(await page.screenshot(clip ? { clip } : {}));
  expect(live).toEqual(samples.map(({ rgb }) => rgb));
  expect(await pixels(Buffer.from(await page.evaluate<number[]>(`png({}, ${JSON.stringify(clip)})`)))).toEqual(live);
}
