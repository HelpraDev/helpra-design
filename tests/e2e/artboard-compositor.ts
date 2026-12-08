import type { Locator, Page } from '@playwright/test';
import sharp from 'sharp';

export async function observeArtboardLayer(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', {
    nodeId: root.nodeId, selector: '.artboard.active [data-preview-layer="current"] iframe',
  });
  const { node } = await cdp.send('DOM.describeNode', { nodeId });
  let layers: { backendNodeId?: number; transform?: number[] }[] | undefined;
  cdp.on('LayerTree.layerTreeDidChange', tree => { layers = tree.layers; });
  await cdp.send('LayerTree.enable');
  return () => {
    const matrix = layers?.find(layer => layer.backendNodeId === node.backendNodeId && layer.transform)?.transform;
    return matrix ? { scale: matrix[0] ?? NaN, x: matrix[12] ?? NaN, y: matrix[13] ?? NaN } : null;
  };
}

export async function edgeContrast(page: Page, clip: { x: number; y: number; width: number; height: number }) {
  const png = await page.screenshot({ clip });
  const { data, info } = await sharp(png).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  let laplacian = 0;
  let flat = 0;
  for (let row = 0; row < info.height; row++) {
    for (let column = 1; column < info.width - 1; column++) {
      const index = row * info.width + column;
      const luminance = data[index] ?? 0;
      laplacian += Math.abs(2 * luminance - (data[index - 1] ?? 0) - (data[index + 1] ?? 0));
      flat += Number(luminance <= 8 || luminance >= 247);
    }
  }
  const count = (info.width - 2) * info.height;
  return { laplacian: laplacian / count, flat: flat / count };
}

export function readPreviewViewport(frame: Locator, size: { width: number; height: number }) {
  return frame.contentFrame().locator('body').evaluate((_, { width, height }) => ({
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    dense: matchMedia('(min-resolution: 2dppx)').matches,
    minWidth: matchMedia(`(min-width: ${width}px)`).matches,
    maxWidth: matchMedia(`(max-width: ${width}px)`).matches,
    wider: matchMedia(`(min-width: ${width + 1}px)`).matches,
    minHeight: matchMedia(`(min-height: ${height}px)`).matches,
    maxHeight: matchMedia(`(max-height: ${height}px)`).matches,
    taller: matchMedia(`(min-height: ${height + 1}px)`).matches,
  }), size);
}

export function declaredPreviewViewport(size: { width: number; height: number }, dpr: number) {
  return { ...size, dpr: Math.fround(dpr), dense: dpr >= 2,
    minWidth: true, maxWidth: true, wider: false, minHeight: true, maxHeight: true, taller: false };
}
