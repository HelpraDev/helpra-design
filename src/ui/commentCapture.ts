import type { Rect } from '../contracts/common.js';
import type { RenderRecord } from '../contracts/render.js';
import type { CaptureLivePreview } from '../render/bridge-client.js';
import { previewCaptureCrop } from '../render/preview-capture-geometry.js';
import type { DesignClient } from './api.js';
import { captureSchema } from './models.js';

export function commentCaptureScale(rect: Rect): 1 | 2 {
  return rect.width * rect.height <= 500_000 ? 2 : 1;
}

export function pngCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('PNG canvas is unavailable');
  return { canvas, context };
}

export async function replayCommentCrop(client: DesignClient, record: RenderRecord, rect: Rect, scale: 1 | 2, signal: AbortSignal) {
  const capture = await client.operation('design_screenshot_region', {
    workingCopyId: record.workingCopyId, renderId: record.renderId, rect, scale,
  }, captureSchema, signal);
  return client.resource(capture.resource.url, signal);
}

export async function drawCommentCrop(context: CanvasRenderingContext2D, png: Blob, width: number, height: number) {
  const image = await createImageBitmap(png);
  try {
    context.drawImage(image, 0, 0, width, height);
  } finally {
    image.close();
  }
}

export async function encodeCommentPng(width: number, height: number, paint: (context: CanvasRenderingContext2D) => void, signal: AbortSignal) {
  let factor = Math.min(1, 2048 / Math.max(width, height));
  for (;;) {
    signal.throwIfAborted();
    const { canvas, context } = pngCanvas(width * factor, height * factor);
    context.scale(factor, factor);
    paint(context);
    const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('PNG encoding failed'));
    }, 'image/png'));
    if (png.size <= 512 * 1024) return png;
    factor *= 0.75;
  }
}

export async function makeRegionAttachment(client: DesignClient, record: RenderRecord, documentRect: Rect,
  scroll: { x: number; y: number }, capture: CaptureLivePreview | undefined, signal: AbortSignal): Promise<File> {
  const scale = commentCaptureScale(documentRect);
  const crop = previewCaptureCrop({ ...documentRect, x: documentRect.x - scroll.x, y: documentRect.y - scroll.y }, record.viewport, scale);
  if (!crop) throw new Error('Region is outside the preview');
  const live = await capture?.(crop.rect, scale, signal);
  if (live === null) throw new Error('Live preview capture failed');
  const png = live ?? await replayCommentCrop(client, record, { ...crop.rect, x: crop.rect.x + scroll.x, y: crop.rect.y + scroll.y }, scale, signal);
  signal.throwIfAborted();
  if (png.size <= 512 * 1024 && (live || Math.max(crop.width, crop.height) <= 2048)) return new File([png], 'region.png', { type: 'image/png' });
  const bitmap = await createImageBitmap(png);
  try {
    const encoded = await encodeCommentPng(bitmap.width, bitmap.height, context => context.drawImage(bitmap, 0, 0), signal);
    return new File([encoded], 'region.png', { type: 'image/png' });
  } finally {
    bitmap.close();
  }
}
