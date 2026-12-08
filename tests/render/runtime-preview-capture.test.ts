import { expect, it, vi } from 'vitest';
import { previewCaptureCrop } from '../../src/render/preview-capture-geometry.js';
import { createPreviewCaptureHandler } from '../../src/render/runtime-capture-channel.js';

it('releases a cancelled frame capture immediately and discards its late result', async () => {
  const reply = vi.fn();
  const requests: Array<{ signal?: AbortSignal; finish: (image: Blob) => void }> = [];
  const capture = createPreviewCaptureHandler(
    (_rect, _scale, _crop, _assets, signal) => new Promise<Blob>(finish => requests.push({ signal, finish })),
    previewCaptureCrop,
    { fonts: {}, linkedStyles: {} },
    reply,
  );
  const rect = { x: 1, y: 1, width: 20, height: 20 };
  const stale = new Blob(['old']);
  const png = new Blob(['new']);
  capture.start({ requestId: 'drawing', rect, scale: 1 });
  capture.cancel('drawing');
  expect(requests[0]?.signal?.aborted).toBe(true);
  capture.start({ requestId: 'region', rect, scale: 2 });
  expect(requests).toHaveLength(2);
  requests[0]?.finish(stale);
  await Promise.resolve();
  expect(reply).not.toHaveBeenCalled();
  requests[1]?.finish(png);
  await Promise.resolve();
  expect(reply).toHaveBeenCalledExactlyOnceWith('region', png);
});
