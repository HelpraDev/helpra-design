import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { request } from 'node:http';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createService } from '../../src/service/index.js';
import { renderRecordSchema } from '../../src/contracts/render.js';
import { threadCoreSchema, type CreateThreadInput } from '../../src/contracts/review.js';
import { treeMembers } from '../../src/publication/digests.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { STORE_DURABLE_PATHS } from '../../src/publication/store.constants.js';
import { serverFixture } from './server-harness.js';

const renderResult = z.object({ ok: z.literal(true), data: renderRecordSchema });
const threadResult = z.object({ ok: z.literal(true), data: threadCoreSchema });
const reviewOperations = ['design_create_comment', 'design_reply_comment', 'design_set_comment_status'];

describe('human comments on a verified published catalog', () => {
 let f: Awaited<ReturnType<typeof serverFixture>>, service: Awaited<ReturnType<typeof createService>>;
 let input: CreateThreadInput;
 const call = (name: string, value: unknown, token = f.token) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
  const req = request(service.controlListenerOrigin + '/api/operations/' + name, {
   method: 'POST', headers: { Host: new URL(f.server.controlOrigin).host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }, response => {
   const chunks: Buffer[] = [];
   response.on('data', (chunk: Buffer) => chunks.push(chunk));
   response.on('error', reject);
   response.on('end', () => {
    try { resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }); }
    catch (error) { reject(error); }
   });
  });
  req.on('error', reject); req.end(JSON.stringify(value));
 });
 beforeAll(async () => {
  f = await serverFixture(); service = await createService(f);
  const project = (await service.workspace.listWorkingCopies()).find(item => item.projectId === f.business.projectId);
  if (!project) throw new Error('Published Business catalog was not registered');
  const rendered = await call('design_render', { workingCopyId: project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  expect(rendered.status).toBe(200);
  const { renderId, contentRevision, theme, scenario, viewport } = renderResult.parse(rendered.body).data;
  input = { workingCopyId: project.workingCopyId, target: { projectId: project.projectId, artboardId: 'artboard-landing-desktop', kind: 'region', rect: { x: 4, y: 8, width: 80, height: 40 } },
   observed: { renderId, contentRevision, theme, scenario, viewport, scroll: { x: 0, y: 0 } }, body: 'Human feedback attached to the published artboard.' };
 }, 30_000);
 afterAll(async () => { await service?.close(); if (f) await rm(f.directory, { recursive: true, force: true }); });

 test('human create, reply, resolve and reopen persist across restart without changing immutable members', async () => {
  const sourceBefore = await treeMembers(f.storeRoot, '', new Set(STORE_DURABLE_PATHS));
  const historyBefore = await treeMembers(f.roots.business, '.system/history');
  const revisionBefore = await service.workspace.revision(input.workingCopyId);
  const created = await call('design_create_comment', input);
  expect(created.status).toBe(200);
  const thread = threadResult.parse(created.body).data;
  expect(thread).toMatchObject({ target: input.target, observed: input.observed, status: 'open', threadVersion: 1, messages: [{ author: 'human', body: input.body }] });
  const reference = { workingCopyId: input.workingCopyId, threadId: thread.id };
  const replied = await call('design_reply_comment', { ...reference, expectedThreadVersion: 1, body: 'A persisted human reply.' });
  expect(replied.status).toBe(200);
  expect(threadResult.parse(replied.body).data).toMatchObject({ threadVersion: 2, messages: [{ author: 'human' }, { author: 'human', body: 'A persisted human reply.' }] });
  const resolved = await call('design_set_comment_status', {
   ...reference, expectedThreadVersion: 2, status: 'resolved',
   scope: { pageId: 'page-landing', expectedRevision: input.observed.contentRevision },
  });
  expect(resolved.status).toBe(200);
  expect(threadResult.parse(resolved.body).data).toMatchObject({ threadVersion: 3, status: 'resolved' });
  for (const [name, value] of [
   ['design_reply_comment', { ...reference, expectedThreadVersion: 1, body: 'Stale reply must not be saved.' }],
   ['design_set_comment_status', { ...reference, expectedThreadVersion: 2, status: 'open' }],
  ] as const) {
   const stale = await call(name, value);
   expect(stale.status).toBe(409); expect(stale.body).toMatchObject({ ok: false, error: { code: 'thread_conflict' } });
  }
  const filename = path.join(f.roots.business, '.system/review/threads', thread.id + '.json');
  const stored = threadCoreSchema.parse(JSON.parse(await readFile(filename, 'utf8')) as unknown);
  expect(stored).toMatchObject({ threadVersion: 3, status: 'resolved', target: input.target });
  await service.close(); service = await createService(f);
  const listed = await call('design_list_comments', { workingCopyId: input.workingCopyId, artboardId: input.target.artboardId });
  expect(listed.status).toBe(200);
  expect(listed.body).toMatchObject({ ok: true, data: { contentRevision: input.observed.contentRevision, threads: [{ thread: stored, anchorStatus: { status: 'exact' } }] } });
  const activeQuery = { workingCopyId: input.workingCopyId, artboardId: input.target.artboardId, status: 'active' };
  expect(await call('design_list_comments', activeQuery)).toMatchObject({ status: 200, body: { ok: true, data: { threads: [], resolvedCount: 1 } } });
  for (const invalid of [{ ...activeQuery, status: 'closed' }, { ...activeQuery, limit: 0 }, { ...activeQuery, cursor: 'not-a-cursor' }]) {
   expect(await call('design_list_comments', invalid)).toMatchObject({ status: 400, body: { ok: false, error: { code: 'invalid_input' } } });
  }
  const reopened = await call('design_set_comment_status', { ...reference, expectedThreadVersion: 3, status: 'open' });
  expect(reopened.status).toBe(200);
  expect(threadResult.parse(reopened.body).data).toMatchObject({ threadVersion: 4, status: 'open', messages: stored.messages });
  expect(await call('design_list_comments', activeQuery)).toMatchObject({ status: 200, body: {
   ok: true, data: { resolvedCount: 0, threads: [{ thread: { id: thread.id, status: 'open' }, anchorStatus: { status: 'exact' } }] },
  } });
  expect((await service.workspace.revision(input.workingCopyId)).contentRevision).toBe(revisionBefore.contentRevision);
  expect(await treeMembers(f.storeRoot, '', new Set(STORE_DURABLE_PATHS))).toEqual(sourceBefore);
  expect(await treeMembers(f.roots.business, '.system/history')).toEqual(historyBefore);
 }, 30_000);

 test.each(['missing snapshot', 'missing manifest', 'corrupt saved bytes'] as const)('human create fails closed without repairing %s', async damage => {
  const snapshot = path.join(f.roots.business, historyPrefix(input.observed.contentRevision));
  const target = damage === 'missing snapshot' ? snapshot : path.join(snapshot, damage === 'missing manifest' ? 'manifest.json' : 'files/src/landing.html');
  const backup = path.join(f.directory, 'preserved-snapshot-entry');
  const sourceBefore = await treeMembers(f.storeRoot, '', new Set(STORE_DURABLE_PATHS));
  await rename(target, backup);
  try {
   if (damage === 'corrupt saved bytes') await writeFile(target, 'corrupt immutable snapshot member');
   const durableBefore = await treeMembers(f.roots.business, '.system');
   const rejected = await call('design_create_comment', input);
   expect(rejected.status).toBe(503);
   expect(rejected.body).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
   expect(await treeMembers(f.roots.business, '.system')).toEqual(durableBefore);
   expect(await treeMembers(f.storeRoot, '', new Set(STORE_DURABLE_PATHS))).toEqual(sourceBefore);
  } finally {
   await rm(target, { recursive: true, force: true });
   await rename(backup, target);
  }
 });

 test('reader stays forbidden and human cannot bypass observation, anchor schemas or source policy', async () => {
  const values = [input, { workingCopyId: input.workingCopyId, threadId: 'thread-forbidden', expectedThreadVersion: 1, body: 'Denied' },
   { workingCopyId: input.workingCopyId, threadId: 'thread-forbidden', expectedThreadVersion: 1, status: 'resolved' }];
  for (const [index, name] of reviewOperations.entries()) {
   const denied = await call(name, values[index], f.agentToken);
   expect(denied.status, name).toBe(403); expect(denied.body).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  }
  // The original observation is intentionally still available from renderer storage after restart.
  for (const invalid of [
   { ...input, target: { ...input.target, projectId: f.works.projectId } },
   { ...input, target: { ...input.target, artboardId: 'artboard-landing-mobile' } },
   { ...input, target: { ...input.target, kind: 'node', rect: undefined } },
   { ...input, observed: { ...input.observed, contentRevision: `sha256:${'f'.repeat(64)}` } },
   { ...input, actor: { kind: 'human', trustedLocal: true } },
  ]) {
   const rejected = await call('design_create_comment', invalid);
   expect(rejected.status).toBe(400); expect(rejected.body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
  for (const name of ['design_apply_changes', 'design_restore_snapshot', 'design_open_project', 'design_clone_project', 'design_import', 'design_mark_addressed', 'design_validate']) {
   const denied = await call(name, {});
   expect(denied.status, name).toBe(403); expect(denied.body).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  }
 });

 test('a published drawing requires a ready render of the populated artboard', async () => {
  const { renderId, ...scene } = input.observed;
  const { artboardId } = input.target;
  const rect = { x: 24, y: 24, width: 80, height: 40 };
  const drawing: CreateThreadInput = {
   ...input, target: { ...input.target, rect }, observed: { ...scene, kind: 'artboard_geometry' },
   drawingGeometry: {
    schemaVersion: 1, coordSpace: 'artboard-px', bounds: rect, pin: { artboardId, x: 32, y: 32 },
    layers: [{ artboardId, viewport: scene.viewport, strokes: [
     { id: 'stroke-1', colorToken: 'copper', strokeWidth: 4, points: [{ x: 32, y: 32 }, { x: 48, y: 48 }] },
    ] }],
   },
  };
  const denied = await call('design_create_comment', drawing);
  expect(denied.body).toMatchObject({ ok: false, error: { code: 'validation_stale' } });
  const saved = await call('design_create_comment', { ...drawing, observed: { ...scene, renderId } });
  expect(saved.status).toBe(200);
  expect(threadResult.parse(saved.body).data.observed.renderId).toBe(renderId);
 });
});
