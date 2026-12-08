import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DesignClient } from '../../src/ui/api.js';
import { commentAttachmentTimeoutMs } from '../../src/ui/commentDeadline.js';
import { reviewImageSchema } from '../../src/contracts/review-image.js';
import { confirmCommentAttachments, mergeRejectedReviewFiles, uploadReviewFiles } from '../../src/ui/reviewAttachmentUpload.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function receipt(file: File, sha256: string) {
  const id = 'att_' + sha256;
  return { id, attachmentId: id, sha256, fileName: file.name, mimeType: file.type,
    byteLength: file.size, url: '/api/resources/image', resourceUri: 'helpra-design://resources/image' };
}

const image = (name: string) => new File([name], name, { type: 'image/png' });
const sha = (file: File) => createHash('sha256').update(file.name).digest('hex');
const client = () => new DesignClient('', 'http://localhost');

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it('gives each file its own deadline and preserves confirmation order', async () => {
  vi.useFakeTimers();
  const files = [image('first.png'), image('second.png')];
  const started = files.map(signal);
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    const index = files.findIndex(file => file.name === JSON.parse(String(init.body)).fileName);
    const file = files[index];
    if (!file) throw new Error('Unexpected file');
    started[index]?.resolve();
    await new Promise(resolve => setTimeout(resolve, 15_000));
    return Response.json({ ok: true, data: receipt(file, sha(file)) });
  }));
  const pending = uploadReviewFiles(client(), 'copy', files);
  for (const request of started) {
    await request.promise;
    await vi.advanceTimersByTimeAsync(15_000);
  }
  const result = await pending;
  expect(result.rejected).toEqual([]);
  expect(result.uploaded.map(item => item.sha256)).toEqual(files.map(sha));
});

it('replays the same bytes once after a lost upload acknowledgement', async () => {
  vi.useFakeTimers();
  const file = image('retry.png');
  const started = signal();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => { started.resolve(); return new Promise(() => {}); })
    .mockResolvedValueOnce(Response.json({ ok: true, data: receipt(file, sha(file)) }));
  vi.stubGlobal('fetch', fetch);
  const result = uploadReviewFiles(client(), 'copy', [file]);
  await started.promise;
  await vi.advanceTimersByTimeAsync(commentAttachmentTimeoutMs);
  expect((await result).uploaded).toEqual([receipt(file, sha(file))]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0]?.[1]?.body).toBe(fetch.mock.calls[1]?.[1]?.body);
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it('discards pending confirmations on cancellation without starting another upload', async () => {
  const file = image('cancel.png');
  const controller = new AbortController();
  const started = signal();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => { started.resolve(); return new Promise(() => {}); });
  vi.stubGlobal('fetch', fetch);
  const pending = uploadReviewFiles(client(), 'copy', [file, image('late.png')], { signal: controller.signal });
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it('rejects a well-formed receipt for different image bytes', async () => {
  const file = image('original.png');
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, data: receipt(file, 'a'.repeat(64)) }));
  vi.stubGlobal('fetch', fetch);
  const result = await uploadReviewFiles(client(), 'copy', [file]);
  expect(result.uploaded).toEqual([]);
  expect(result.rejected).toEqual([{ file, reason: 'upload', message: expect.stringMatching(/подтвердил|confirm/), attachmentId: 'att_' + sha(file) }]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('matches distinct saved images regardless of order, names or signed links', () => {
  const first = image('first.png');
  const second = image('second.png');
  const a = reviewImageSchema.parse(receipt(first, sha(first)));
  const b = reviewImageSchema.parse(receipt(second, sha(second)));
  expect(confirmCommentAttachments([a, b, a], [b, { ...a, url: '/signed', fileName: 'alias.png' }])).toBe(true);
  expect(confirmCommentAttachments([a, b], [a])).toBe(false);
  expect(confirmCommentAttachments([a, b], [a, a])).toBe(false);
  expect(confirmCommentAttachments([a], [{ ...a, sha256: b.sha256 }])).toBe(false);
});

it('keeps reasons for every rejected file and deduplicates bytes before spending slots', async () => {
  const valid = Array.from({ length: 7 }, (_, index) => image(`${index}.png`));
  const first = valid[0]!;
  const duplicate = new File([first], 'same bytes.png', { type: first.type });
  const unsupported = new File(['document'], 'file.txt', { type: 'text/plain' });
  const empty = new File([], 'empty.png', { type: 'image/png' });
  const fetch = vi.fn(async (_url, init: RequestInit) => {
    const file = valid.find(file => file.name === JSON.parse(String(init.body)).fileName);
    if (!file) throw new Error('Unexpected file');
    return Response.json({ ok: true, data: receipt(file, sha(file)) });
  });
  vi.stubGlobal('fetch', fetch);
  const result = await uploadReviewFiles(client(), 'copy', [first, duplicate, unsupported, empty, ...valid.slice(1)]);
  expect(result.uploaded).toHaveLength(6);
  expect(result.rejected.map(({ file, reason }) => [file.name, reason])).toEqual([['file.txt', 'mime'], ['empty.png', 'size'], ['6.png', 'limit']]);
  const full = await uploadReviewFiles(client(), 'copy', [valid[6]!, duplicate], { existing: result.uploaded });
  expect(full.rejected.map(item => item.reason)).toEqual(['limit']);
  expect(fetch).toHaveBeenCalledTimes(6);
  const existing = result.uploaded.slice(1);
  const retry = await uploadReviewFiles(client(), 'copy', [valid[6]!], { existing });
  expect(retry.uploaded).toHaveLength(1);
  expect(mergeRejectedReviewFiles(result.rejected, retry.rejected, [...existing, ...retry.uploaded], [valid[6]!])
    .map(item => item.file.name)).toEqual(['file.txt', 'empty.png']);
});
