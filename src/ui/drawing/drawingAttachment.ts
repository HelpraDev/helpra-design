import type { Artboard } from '../../contracts/project.js';
import { defaultArtboardScene, type RenderRecord } from '../../contracts/render.js';
import type { DrawingArtboardLayer } from '../../contracts/review.js';
import type { CaptureLivePreview } from '../../render/bridge-client.js';
import { drawingCrop } from '../../review/drawing-crop.js';
import { ApiError } from '../ApiError.js';
import type { DesignClient } from '../api.js';
import { backgroundCss, withArtboardColors } from '../artboardBackground.js';
import { commentCaptureScale, drawCommentCrop, encodeCommentPng, pngCanvas, replayCommentCrop } from '../commentCapture.js';
import { renderSchema } from '../models.js';
import { publicSandbox } from '../publicSandbox.js';
import { message } from '../workbenchI18n.js';
import { drawTextImage } from './drawingTextImage.js';
import { drawingColorCss, smoothStrokePath } from './drawingUtils.js';

export type DrawingCaptureLayer = {
  artboard: Artboard;
  layer: DrawingArtboardLayer;
  blank: boolean;
  render?: RenderRecord;
  capture?: CaptureLivePreview;
};

function captureError() {
  return new ApiError('capture_unavailable', message('drawingImageFailed'));
}

async function drawLayerOnCanvas(context: CanvasRenderingContext2D, artboard: Artboard, layer: DrawingArtboardLayer) {
  context.lineCap = 'round';
  context.lineJoin = 'round';
  withArtboardColors(artboard.theme, resolve => {
    for (const stroke of layer.strokes) {
      context.strokeStyle = resolve(drawingColorCss(stroke.colorToken));
      context.lineWidth = stroke.strokeWidth;
      context.stroke(new Path2D(smoothStrokePath(stroke.points)));
    }
  });
  await drawTextImage(context, layer.texts ?? [], artboard.viewport, artboard.theme);
}

async function captureLayer(client: DesignClient, workingCopyId: string, contentRevision: string, spec: DrawingCaptureLayer, signal: AbortSignal) {
  const { artboard, layer, blank } = spec;
  const rect = drawingCrop(layer);
  const scale = commentCaptureScale(rect);
  const pixelRatio = Math.min(scale, 2048 / Math.max(rect.width, rect.height));
  const { canvas, context } = pngCanvas(rect.width * pixelRatio, rect.height * pixelRatio);
  context.scale(pixelRatio, pixelRatio);
  context.fillStyle = withArtboardColors(artboard.theme, resolve => resolve(backgroundCss(artboard.background)));
  context.fillRect(0, 0, rect.width, rect.height);
  const live = !blank && await spec.capture?.(rect, scale, signal);
  if (live === null) throw captureError();
  let renderId: string | null = null;
  if (live) {
    if (!spec.render) throw captureError();
    renderId = spec.render.renderId;
    await drawCommentCrop(context, live, rect.width, rect.height);
  } else if (!blank && publicSandbox) {
    const { sandboxArtboardImage } = await import('../../sandbox/artboardImage.js');
    const image = await sandboxArtboardImage(artboard);
    const ratio = image.naturalWidth / artboard.viewport.width;
    context.drawImage(image, rect.x * ratio, rect.y * ratio, rect.width * ratio, rect.height * ratio, 0, 0, rect.width, rect.height);
  } else if (!blank) {
    const render = spec.render ?? await client.operation('design_render', {
      workingCopyId, contentRevision, artboardId: artboard.id, ...defaultArtboardScene(artboard),
    }, renderSchema, signal);
    if (render.status !== 'ready') throw captureError();
    renderId = render.renderId;
    await drawCommentCrop(context, await replayCommentCrop(client, render, rect, scale, signal), rect.width, rect.height);
  }
  signal.throwIfAborted();
  context.translate(-rect.x, -rect.y);
  await drawLayerOnCanvas(context, artboard, layer);
  return { canvas, renderId };
}

export async function makeDrawingAttachment(client: DesignClient, workingCopyId: string, revision: string, layers: DrawingCaptureLayer[], signal: AbortSignal) {
  const images: HTMLCanvasElement[] = [];
  const metadata: { artboardId: string; renderId: string | null }[] = [];
  for (const spec of layers) {
    signal.throwIfAborted();
    const { canvas, renderId } = await captureLayer(client, workingCopyId, revision, spec, signal);
    images.push(canvas);
    metadata.push({ artboardId: spec.artboard.id, renderId });
  }
  const columns = Math.ceil(Math.sqrt(images.length));
  const rows = Math.ceil(images.length / columns);
  const width = Math.max(...images.map(image => image.width)), height = Math.max(...images.map(image => image.height));
  const gap = images.length === 1 ? 0 : 8;
  const png = await encodeCommentPng(columns * width + (columns - 1) * gap, rows * height + (rows - 1) * gap, context => {
    for (const [index, image] of images.entries()) {
      const x = index % columns * (width + gap), y = Math.floor(index / columns) * (height + gap);
      context.drawImage(image, x, y);
    }
  }, signal);
  return { file: new File([png], 'drawing.png', { type: png.type }), metadata };
}
