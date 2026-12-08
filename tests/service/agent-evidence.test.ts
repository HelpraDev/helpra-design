import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { AgentCommentDispatchPayload } from '../../src/embed/types.js';
import { commentImageTtl, prepareCommentEvidence, sweepCommentImages } from '../../src/service/agent/comment-evidence.js';
import { dispatchPayloadSchema, MAX_DISPATCH_IMAGE_BYTES } from '../../src/service/agent/payload.js';

const payload: AgentCommentDispatchPayload = {
  schemaVersion: 1, dispatchId: 'dsp_' + 'b'.repeat(32), host: 'local-cli', targetAgentId: 't3code:thread:fixture',
  project: { projectId: 'design', workingCopyId: 'copy', name: 'Design fixture', contentRevision: 'sha256:' + '1'.repeat(64) },
  artboard: { canvasId: 'canvas', pageId: 'page', artboardId: 'board', name: 'Board', theme: 'dark',
    viewport: { width: 640, height: 480 }, isEmptySketch: false, isReference: false },
  comment: { threadId: 'thread', threadVersion: 1, text: 'A fixture message', anchor: {}, hasPencilDrawing: true },
  deepLink: 'https://design.example.org/?threadId=thread',
};
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'evidence with spaces-')); });
afterEach(async () => rm(root, { recursive: true, force: true }));
function attachment(dataBase64: string, index: number, mimeType: 'image/png' | 'image/jpeg' = 'image/png') {
  return { attachmentId: 'fixture-' + index, fileName: 'Кадр \x60review\x60.png', mimeType,
    resourceUri: 'helpra-design://resources/fixture-' + index, url: 'https://design.example.org/api/resources/fixture-' + index, dataBase64 };
}
async function png() {
  return sharp({ create: { width: 12, height: 9, channels: 3, background: '#9a5030' } }).png().toBuffer();
}

it('caches C02 PNG and six real photo attachments in an isolated attempt with original MIME and dimensions', async () => {
  const screenshot = await png();
  const photo = await sharp(screenshot).jpeg().toBuffer();
  const comment = { ...payload.comment, screenshotPngBase64: screenshot.toString('base64'),
    attachments: Array.from({ length: 6 }, (_, i) => attachment(photo.toString('base64'), i, 'image/jpeg')) };
  const prepared = await prepareCommentEvidence({ ...payload, comment }, root, 't3code', 'same-host');
  expect(prepared.summary.screenshot).toBe('available');
  expect(prepared.summary.items.map(item => item.mode)).toEqual(Array(7).fill('local-path'));
  const cache = path.join(root, 't3code-comment-images');
  const [attempt] = await readdir(cache);
  if (!attempt) throw new Error('No evidence cache');
  const files = await readdir(path.join(cache, attempt));
  expect(files.filter(file => file.endsWith('.jpg'))).toHaveLength(6);
  const bytes = await readFile(path.join(cache, attempt, 'C02-screenshot.png'));
  expect(bytes).toEqual(screenshot);
  expect(await sharp(bytes).metadata()).toMatchObject({ width: 12, height: 9, format: 'png' });
  await prepared.releaseRejected();
  expect(await readdir(cache)).toEqual([]);
});

it('takes a resource-only path for a remote host, bad signature, or inaccessible local cache', async () => {
  const bytes = (await png()).toString('base64');
  const comment = { ...payload.comment, attachments: [attachment(bytes, 1)], screenshotPngBase64: bytes,
    screenshotResourceUri: 'helpra-design://resources/screenshot-fixture' };
  const remote = await prepareCommentEvidence({ ...payload, comment }, root, 't3code', 'unknown');
  expect(remote.summary.items.map(item => item.mode)).toEqual(['mcp-resource', 'mcp-resource']);
  expect(remote.references.join('\n')).not.toContain(root);
  const invalid = await prepareCommentEvidence({ ...payload, comment: { ...comment, screenshotPngBase64: 'bm90LXBuZw==' } }, root, 't3code', 'same-host');
  expect(invalid.summary.items[0]?.mode).toBe('mcp-resource');
  await invalid.releaseRejected();
  const obstructed = path.join(root, 'obstructed');
  await mkdir(obstructed);
  await writeFile(path.join(obstructed, 't3code-comment-images'), 'fixture');
  const degraded = await prepareCommentEvidence({ ...payload, comment }, obstructed, 't3code', 'same-host');
  expect(degraded.summary.items.map(item => item.mode)).toEqual(['mcp-resource', 'mcp-resource']);
});

it.each(['drawing.png', 'region.png'])('writes %s to Orca Files even after the pool exhausts the inline budget', async fileName => {
  const bytes = await png();
  const id = 'att_' + 'a'.repeat(64);
  const resourceId = 'review_image_' + 'b'.repeat(64) + '_' + 'a'.repeat(64);
  const artboard = payload.artboard;
  const comment = {
    ...payload.comment, hasPencilDrawing: fileName === 'drawing.png',
    drawingAttachmentId: fileName === 'drawing.png' ? id : undefined, messageId: 'message', deepLink: payload.deepLink,
    observedRevision: payload.project.contentRevision, viewport: artboard.viewport, scroll: { x: 0, y: 0 },
    attachments: [{ ...attachment('', 0), attachmentId: id, fileName,
      dataBase64: undefined, resourceUri: `helpra-design://resources/${resourceId}` }],
  };
  const sent = dispatchPayloadSchema.parse({ ...payload,
    commentPool: { canvasId: artboard.canvasId, artboards: [{ artboard, threads: [comment] }] },
  });
  const evidence = await prepareCommentEvidence(sent, root, 'orca', 'same-host', async actual => {
    expect(actual).toBe(resourceId);
    return bytes;
  });
  expect(evidence.summary.items).toEqual([{ id: '1-' + id, mode: 'local-path' }]);
  const [reference] = evidence.references;
  expect(reference?.endsWith(`-${fileName}\x60`)).toBe(true);
  expect(await readFile(reference?.slice(1, -1) ?? '')).toEqual(bytes);
  await evidence.releaseRejected();
});

it('sweeps after 24 hours, preserving the active attempt, current and foreign entries and symlink sentinels', async () => {
  const prepared = await prepareCommentEvidence({ ...payload, comment: { ...payload.comment,
    screenshotPngBase64: (await png()).toString('base64') } }, root, 't3code', 'same-host');
  const cache = path.join(root, 't3code-comment-images');
  const [name] = await readdir(cache);
  if (!name) throw new Error('Missing cache');
  const attempt = path.join(cache, name);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const before = new Date(now - commentImageTtl - 1000);
  const exact = new Date(now - commentImageTtl);
  await utimes(attempt, before, before);
  const near = path.join(cache, 'dsp_' + 'a'.repeat(32) + '-Ab12cD');
  await mkdir(near); await utimes(near, exact, exact);
  const foreign = path.join(root, 'outside');
  await mkdir(foreign); await writeFile(path.join(foreign, 'sentinel'), 'fixture');
  await symlink(foreign, path.join(cache, 'dsp_' + 'c'.repeat(32) + '-Ab12cD'), process.platform === 'win32' ? 'junction' : 'dir');
  await sweepCommentImages(root, 't3code', now);
  expect(await readdir(attempt)).toEqual(['C02-screenshot.png']);
  prepared.finish();
  await sweepCommentImages(root, 't3code', now);
  await expect(readdir(attempt)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(near)).toEqual([]);
  expect(await readFile(path.join(foreign, 'sentinel'), 'utf8')).toBe('fixture');
});

it('bounds aggregate inline data and attachment count at the legacy bridge parser', () => {
  const base64 = Buffer.alloc(MAX_DISPATCH_IMAGE_BYTES, 1).toString('base64');
  expect(dispatchPayloadSchema.safeParse({ ...payload, comment: { ...payload.comment, attachments: [attachment(base64, 0)] } }).success).toBe(true);
  expect(dispatchPayloadSchema.safeParse({ ...payload, comment: { ...payload.comment,
    attachments: [attachment(base64, 0), attachment('AQ==', 1)] } }).success).toBe(false);
  expect(dispatchPayloadSchema.safeParse({ ...payload, comment: { ...payload.comment,
    attachments: Array.from({ length: 7 }, (_, index) => attachment('AQ==', index)) } }).success).toBe(false);
});
