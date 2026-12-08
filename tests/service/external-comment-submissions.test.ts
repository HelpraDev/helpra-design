import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { commentSubmissionId, submissionClockAhead, submissionClockDetailsSchema, submissionRetryDetailsSchema } from '../../src/contracts/comment-submission.js';
import { browserCreationReceipt } from '../../src/review/thread-creation-receipt.js';
import { ReviewStore } from '../../src/review/storage.js';
import { ExternalGrants } from '../../src/service/external/grants.js';
import { expect, test, vi } from 'vitest';
import sharp from 'sharp';
import { z } from 'zod';
import type { CreateThreadInput } from '../../src/contracts/review.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { errorCode } from '../fixtures/external-account.js';

const artboardId = 'artboard-landing-desktop';
const mobile = 'artboard-landing-mobile';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+aXYAAAAASUVORK5CYII=';
const image = { fileName: 'reply.png', mimeType: 'image/png', base64: png } as const;

test('the submission receipt survives hidden neighbors and stale grants, and reports a deleted thread', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId } = fx.a;
    const render = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const { renderId, contentRevision, theme, viewport, scenario } = render;
    const staged = await fx.success('design_upload_review_attachment', { workingCopyId, ...image }, headers);
    const input: CreateThreadInput = {
      workingCopyId, submissionId: randomUUID(), attachmentIds: [staged.attachmentId], body: 'Keep this single comment',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const saved = await fx.success('design_create_comment', input, headers);
    await fx.success('design_delete_artboard', { workingCopyId, artboardId: mobile,
      expectedRevision: contentRevision, operationId: randomUUID() }, headers);
    const replay = await fx.success('design_create_comment', input, headers);
    expect(replay).toMatchObject({ id: saved.id, threadVersion: 1, messages: [{ id: saved.messages[0]?.id }] });
    const differentUser = await fx.session('admin');
    const unrelated = await fx.op('design_create_comment', input, differentUser.headers);
    expect(errorCode(unrelated)).toBe('submission_not_saved');
    const staleRequest = { ...input, submissionId: randomUUID(), body: 'Keep the draft after an obsolete render' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const stale = await fx.op('design_create_comment', staleRequest, headers);
      expect(stale.status).toBe(409);
      expect(errorCode(stale)).toBe('submission_not_saved');
    }
    const listed = await fx.success('design_list_comments', { workingCopyId }, headers);
    expect(listed.threads.map(({ thread }) => thread.id)).toEqual([saved.id]);
    const current = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const revised = { ...staleRequest, observed: { ...input.observed, renderId: current.renderId }, body: 'Edited draft with the same upload' };
    expect(errorCode(await fx.op('design_create_comment', revised, headers))).toBe('operation_conflict');
    const fresh = await fx.success('design_create_comment', { ...revised, submissionId: randomUUID() }, headers);
    expect(fresh.messages[0]?.attachments?.[0]?.attachmentId).toBe(staged.attachmentId);

    await fx.success('design_delete_comment', { workingCopyId, threadId: saved.id, expectedThreadVersion: saved.threadVersion }, headers);
    const deleted = await fx.op('design_create_comment', input, headers);
    expect(deleted.status).toBe(410);
    expect(errorCode(deleted)).toBe('submission_deleted');
    expect(errorCode(await fx.op('design_create_comment', { ...input, body: 'Another comment' }, headers))).toBe('operation_conflict');
    expect((await fx.success('design_list_comments', { workingCopyId }, headers)).threads.map(({ thread }) => thread.id)).toEqual([fresh.id]);
  } finally { await fx.close(); }
}, 30_000);

test('external commit retires a valid staged grant whose attachment metadata disappeared', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId, rootPath } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const staged = await fx.success('design_upload_review_attachment', { workingCopyId, ...image }, headers);
    const sha256 = createHash('sha256').update(Buffer.from(image.base64, 'base64')).digest('hex');
    const metadata = join(rootPath, '.system/review/attachments', `att_${sha256}.json`);
    const savedMetadata = await readFile(metadata);
    await unlink(metadata);
    const input: CreateThreadInput = {
      workingCopyId, submissionId: randomUUID(), attachmentIds: [staged.attachmentId], body: 'Keep the original draft',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const first = await fx.op('design_create_comment', input, headers);
    expect(first.status).toBe(409);
    expect(errorCode(first)).toBe('submission_not_saved');
    const journal = await readFile(join(rootPath, '.system/review/comment-submissions/rejections.json'), 'utf8');
    expect(JSON.parse(journal)).toMatchObject({ entries: [{ code: 'submission_not_saved' }] });
    await writeFile(metadata, savedMetadata);
    const retry = await fx.op('design_create_comment', input, headers);
    expect(retry.status).toBe(409);
    expect(errorCode(retry)).toBe('submission_not_saved');
    expect((await fx.success('design_list_comments', { workingCopyId }, headers)).threads).toEqual([]);
    const refreshed = await fx.success('design_upload_review_attachment', { workingCopyId, ...image }, headers);
    const thread = await fx.success('design_create_comment', {
      ...input, submissionId: randomUUID(), attachmentIds: [refreshed.attachmentId], body: 'Edited after restoring the image',
    }, headers);
    expect(thread.messages[0]).toMatchObject({ body: 'Edited after restoring the image', attachments: [{ sha256 }] });
  } finally { await fx.close(); }
}, 30_000);

test('drawing-only owners can replay their original message without seeing a concurrent reply or its attachment', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers: author } = await fx.session('reviewer');
    const { headers: designer } = await fx.session('designer');
    const { workingCopyId, projectId, projectKey } = fx.a;
    expect(await fx.store.access({ action: 'saveRole', roleId: 'drawing-only', name: 'Drawing only',
      permissions: ['drawing.annotate'], version: null, now: Date.now() })).toBe(true);
    expect(await fx.store.access({ action: 'setMembership', projectKey, userId: fx.memberIds.reviewer,
      expectedVersion: 1, overrideRole: 'drawing-only' })).toMatchObject({ version: 2 });
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, author);
    const mobileRender = await fx.success('design_render', { workingCopyId, artboardId: mobile }, author);
    const rect = { x: 8, y: 8, width: 20, height: 20 };
    const input: CreateThreadInput = {
      workingCopyId, submissionId: randomUUID(), body: 'My drawing', inlineAttachments: [{ ...image, fileName: 'drawing.png' }],
      target: { projectId, artboardId, kind: 'region', rect },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
      drawingGeometry: { schemaVersion: 1, coordSpace: 'artboard-px', pin: { artboardId, x: 10, y: 10 }, bounds: rect,
        layers: [{ artboardId, viewport }, { artboardId: mobile, viewport: mobileRender.viewport }].map(layer => ({
          ...layer, strokes: [{ id: randomUUID(), colorToken: 'copper', strokeWidth: 2,
            points: [{ x: 10, y: 10 }, { x: 20, y: 20 }] }] })) },
      drawingLayerRenders: [{ artboardId, renderId }, { artboardId: mobile, renderId: mobileRender.renderId }],
    };
    const legacy = { ...input, submissionId: randomUUID(), drawingLayerRenders: undefined };
    const recapture = await fx.op('design_create_comment', legacy, author);
    expect(recapture.status).toBe(409);
    expect(errorCode(recapture)).toBe('drawing_recapture_required');
    expect((await fx.success('design_list_comments', { workingCopyId }, designer)).threads).toEqual([]);
    const saved = await fx.success('design_create_comment', input, author);
    expect(saved.messages[0]?.isOwn).toBe(true);
    const replyPng = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
    const attachment = await fx.success('design_upload_review_attachment', { workingCopyId, ...image, base64: replyPng.toString('base64') }, designer);
    const replied = await fx.success('design_reply_comment', { workingCopyId, threadId: saved.id, expectedThreadVersion: saved.threadVersion,
      body: 'Other user reply', attachmentIds: [attachment.attachmentId] }, designer);
    expect(replied.messages[1]?.attachments?.[0]?.fileName).toBe('reply.png');
    expect((await fx.op('design_list_comments', { workingCopyId }, author)).status).toBe(403);
    const replay = await fx.success('design_create_comment', input, author);
    expect(replay.id).toBe(saved.id);
    expect(replay.messages).toHaveLength(1);
    expect(replay.messages[0]).toMatchObject({ id: saved.messages[0]?.id, isOwn: true, body: 'My drawing',
      attachments: [{ fileName: 'drawing.png' }] });
    expect(JSON.stringify(replay)).not.toContain('reply.png');

    const imageUrl = replay.messages[0]?.attachments?.[0]?.url;
    expect(replay.drawingGeometry?.layers.map(layer => layer.artboardId)).toEqual([artboardId, mobile]);
    if (!imageUrl) throw new Error('Missing drawing image grant');
    expect((await fx.raw(imageUrl, author)).status).toBe(200);
    await fx.success('design_delete_artboard', { workingCopyId, artboardId: mobile,
      expectedRevision: contentRevision, operationId: randomUUID() }, designer);
    expect((await fx.raw(imageUrl, author)).status).toBe(404);
    const hidden = await fx.op('design_create_comment', input, author);
    expect(hidden.status).toBe(404);
    expect(hidden.body).not.toContain(mobile);
    expect(hidden.body).not.toContain('drawing.png');
    expect((await fx.op('design_list_comments', { workingCopyId }, author)).status).toBe(403);
  } finally { await fx.close(); }
}, 30_000);

test.each(['legacy retry', 'fresh write'])('migrates legacy rejection files at first access through a %s on TLS', async first => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId, rootPath } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const input: CreateThreadInput = {
      workingCopyId, submissionId: randomUUID(), body: 'Legacy rejected comment',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const receipt = browserCreationReceipt(input, 'human', fx.memberIds.designer);
    if (!receipt) throw new Error('Missing legacy receipt identity');
    const directory = join(rootPath, '.system/review', receipt.directory);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, receipt.threadId + '.unwritten.json'), JSON.stringify({ ...receipt.record, code: 'submission_not_saved' }));
    const fresh = { ...input, submissionId: commentSubmissionId(randomUUID()), body: 'Fresh comment' };
    const retry = async () => {
      const response = await fx.op('design_create_comment', input, headers);
      expect(response.status).toBe(409);
      expect(errorCode(response)).toBe('submission_not_saved');
    };
    if (first === 'legacy retry') {
      await retry();
      expect(await readdir(directory)).toEqual(['rejections.json']);
    }
    const saved = await fx.success('design_create_comment', fresh, headers);
    expect(await readdir(directory)).toEqual(['rejections.json']);
    await retry();
    expect((await fx.success('design_list_comments', { workingCopyId }, headers)).threads.map(({ thread }) => thread.id)).toEqual([saved.id]);
  } finally { await fx.close(); }
}, 30_000);

test('a TLS age rejection survives a backwards wall-clock change and exposes an admissible replacement', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const now = Date.now();
    const submittedAt = now - 25 * 60 * 60 * 1000;
    const input: CreateThreadInput = {
      workingCopyId, submissionId: commentSubmissionId(randomUUID(), submittedAt), body: 'Age rejected comment',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const refused = await fx.op('design_create_comment', input, headers);
    expect(refused.status).toBe(409);
    const { error } = z.object({ error: z.object({ code: z.literal('submission_not_saved'), details: submissionRetryDetailsSchema }) })
      .parse(JSON.parse(refused.body));
    expect(error.details.nextSubmissionTime).toBe(submittedAt + 1);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 49 * 60 * 60 * 1000);
    try {
      const repeated = await fx.op('design_create_comment', input, headers);
      expect(repeated.status).toBe(409);
      expect(errorCode(repeated)).toBe('submission_not_saved');
      const saved = await fx.success('design_create_comment', {
        ...input, submissionId: commentSubmissionId(randomUUID(), error.details.nextSubmissionTime), body: 'Fresh replacement',
      }, headers);
      expect((await fx.success('design_list_comments', { workingCopyId }, headers)).threads.map(({ thread }) => thread.id)).toEqual([saved.id]);
    } finally { clock.mockRestore(); }
  } finally { await fx.close(); }
}, 30_000);

test('the TLS clock rejection retires only the rejected key and survives clock convergence', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const { headers: other } = await fx.session('admin');
    const { workingCopyId, projectId, rootPath } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const skewed = Date.now() + 5 * 60_000;
    const input: CreateThreadInput = {
      workingCopyId, submissionId: commentSubmissionId(randomUUID(), skewed), body: 'Save this comment once',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const refused = await fx.op('design_create_comment', input, headers);
    expect(refused.status).toBe(400);
    const schema = z.object({ error: z.object({ code: z.literal(submissionClockAhead), details: submissionClockDetailsSchema }) });
    const { error } = schema.parse(JSON.parse(refused.body));
    expect(error.details.retired).toBe(true);
    expect(error.details.nextSubmissionTime).toBeUndefined();
    const journal: unknown = JSON.parse(await readFile(join(rootPath, '.system/review/comment-submissions/rejections.json'), 'utf8'));
    expect(journal).toMatchObject({ rejectThrough: 0, ownedClockRejections: [{ submittedAt: skewed }] });

    const saved = await Promise.all([
      fx.success('design_create_comment', { ...input, submissionId: commentSubmissionId(randomUUID(), error.details.serverTime) }, headers),
      fx.success('design_create_comment', { ...input, submissionId: commentSubmissionId(randomUUID()), body: 'Other client' }, other),
    ]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(skewed);
    try {
      const replay = await fx.op('design_create_comment', input, headers);
      expect(replay.status).toBe(400);
      expect(schema.parse(JSON.parse(replay.body)).error.details.retired).toBe(true);
      const comments = await fx.success('design_list_comments', { workingCopyId }, headers);
      expect(comments.threads.map(({ thread }) => thread.id).sort()).toEqual(saved.map(thread => thread.id).sort());
    } finally { clock.mockRestore(); }
  } finally { await fx.close(); }
}, 30_000);

test.each([false, true])('the TLS browser and MCP bearer share one clock rejection quota per account (legacy: %s)', async legacy => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const { headers: other } = await fx.session('admin');
    const mcp = await externalMcp(fx, 'designer');
    const { workingCopyId, projectId, rootPath } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const input = (): CreateThreadInput => ({
      workingCopyId, submissionId: commentSubmissionId(randomUUID(), Date.now() + 5 * 60_000), body: 'Clock skew',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    });
    const rejected = { ok: false, error: { code: submissionClockAhead, details: { retired: true } } };
    for (let index = 0; index < 8; index++) {
      const response = await fx.op('design_create_comment', input(), headers);
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject(rejected);
      expect(await mcp.call('design_create_comment', input())).toMatchObject(rejected);
      if (legacy && index === 3) {
        const path = join(rootPath, '.system/review/comment-submissions/rejections.json');
        const stored = z.looseObject({ ownedClockRejections: z.array(z.looseObject({ owner: z.string() })) })
          .parse(JSON.parse(await readFile(path, 'utf8')));
        expect(stored.ownedClockRejections).toHaveLength(8);
        for (const [position, entry] of stored.ownedClockRejections.entries()) {
          const actor = position % 2 === 0 ? 'human' : 'agent';
          entry.owner = createHash('sha256').update(JSON.stringify([actor, fx.memberIds.designer])).digest('hex');
        }
        await writeFile(path, JSON.stringify(stored));
      }
    }
    const browserOverLimit = await fx.op('design_create_comment', input(), headers);
    expect(browserOverLimit.status).toBe(503);
    expect(errorCode(browserOverLimit)).toBe('service_unavailable');
    expect(await mcp.call('design_create_comment', input())).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
    const independent = await fx.op('design_create_comment', input(), other);
    expect(independent.status).toBe(400);
    expect(JSON.parse(independent.body)).toMatchObject(rejected);
    expect((await fx.success('design_list_comments', { workingCopyId }, headers)).threads).toEqual([]);
  } finally { await fx.close(); }
}, 30_000);

test.each([
  { variant: 'age cutoff', shift: -25 * 60 * 60 * 1000 },
  { variant: 'legacy migration', shift: 0 },
  { variant: 'clock rejection', shift: 5 * 60_000 },
])('revoking membership during TLS preflight leaves the $variant untouched', async ({ variant, shift }) => {
  const fx = await externalEditorFixture({ tls: true });
  let resume = () => {};
  const held = new Promise<void>(resolve => { resume = resolve; });
  let pending: Promise<unknown> | undefined;
  const read = ReviewStore.prototype.readBytes;
  const readBytes = vi.spyOn(ReviewStore.prototype, 'readBytes');
  try {
    const { headers } = await fx.session('designer');
    const { headers: admin } = await fx.session('admin');
    const { workingCopyId, projectId, rootPath, projectKey } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const input: CreateThreadInput = {
      workingCopyId, submissionId: commentSubmissionId(randomUUID(), Date.now() + shift), body: 'Rejected after revocation',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const directory = join(rootPath, '.system/review/comment-submissions');
    await mkdir(directory, { recursive: true });
    const journal = { rejectThrough: 0, legacyClosed: false, legacyMigrated: variant === 'legacy migration' ? undefined : true, entries: [] };
    const legacy = browserCreationReceipt({ ...input, submissionId: randomUUID() }, 'human', fx.memberIds.designer);
    if (!legacy) throw new Error('Missing legacy identity');
    await writeFile(join(directory, 'rejections.json'), JSON.stringify(journal));
    await writeFile(join(directory, legacy.threadId + '.unwritten.json'), JSON.stringify({ ...legacy.record, code: 'submission_not_saved' }));
    const files = async () => Promise.all((await readdir(directory)).map(async name => {
      const filename = join(directory, name);
      const { ino, mtimeNs } = await stat(filename, { bigint: true });
      return { name, ino, mtimeNs, content: await readFile(filename, 'utf8') };
    }));
    const before = await files();
    let reading = false;
    readBytes.mockImplementation(async function (this: ReviewStore, copy, child, filename) {
      if (!reading && child === 'comment-submissions' && filename === 'rejections.json') {
        reading = true;
        await held;
      }
      return read.call(this, copy, child, filename);
    });

    const attempt = fx.op('design_create_comment', input, headers);
    pending = attempt.catch(() => undefined);
    await vi.waitFor(() => expect(reading).toBe(true));
    const membership = `/api/external/admin/projects/${projectKey}/members/${fx.memberIds.designer}`;
    expect((await fx.raw(membership, { ...admin, 'If-Match': '"1"' }, 'DELETE')).status).toBe(200);
    resume();

    expect((await attempt).status).toBe(404);
    expect(await files()).toEqual(before);
    expect((await fx.success('design_list_comments', { workingCopyId }, admin)).threads).toEqual([]);
  } finally {
    resume();
    await pending;
    readBytes.mockRestore();
    await fx.close();
  }
}, 30_000);

test('TLS comment preflight replays a cold node without persisting its preview grant', async () => {
  const launched = vi.fn();
  const fx = await externalEditorFixture({ tls: true, beforeReplayLaunch: async () => { launched(); } });
  const saveGrants = vi.spyOn(ExternalGrants.prototype, 'save');
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    await fx.success('design_create_comment', {
      workingCopyId, submissionId: commentSubmissionId(randomUUID()), body: 'Cold node comment',
      target: { projectId, artboardId, kind: 'node', nodeId: 'hero-primary' },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    }, headers);

    expect(launched).toHaveBeenCalledOnce();
    expect(saveGrants.mock.calls.flatMap(([grants]) => grants.map(grant => grant.kind))).not.toContain('capture-preview');
  } finally {
    saveGrants.mockRestore();
    await fx.close();
  }
}, 30_000);
