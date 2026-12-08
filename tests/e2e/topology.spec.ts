import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { artboardSchema, canvasSchema, pageSchema } from '../../src/contracts/project.js';
import { restoreEntityResultSchema, trashListSchema } from '../../src/contracts/trash.js';
import { test, expect } from './fixture.js';
import { applySchema, contextSchema } from './schemas.js';
import { commentsSchema, createComment } from './comments.js';

const located = <T extends z.ZodType>(schema: T) => z.object({ path: z.string(), value: schema });
const topologyContextSchema = contextSchema.extend({ topology: z.object({ canvases: z.array(located(canvasSchema)), pages: z.array(located(pageSchema)), artboards: z.array(located(artboardSchema)) }) });

test('rename and move preserve IDs, duplicate forks source, and restore returns the original discussion', async ({ design }) => {
  const thread = await createComment(design);
  const workingCopyId = design.workingCopyId;
  const cssBefore = await readFile(join(design.projectRoot, 'components/button/button.css'), 'utf8');
  const before = await design.client.operation('design_get_context', { workingCopyId, detail: 'topology' }, topologyContextSchema);
  const original = before.topology.artboards.find(({ value }) => value.id === thread.target.artboardId);
  if (!original) throw new Error('Canonical landing artboard was missing');
  let receipt = await design.client.operation('design_mutate_topology', { workingCopyId, operationId: randomUUID(), expectedRevision: before.contentRevision, kind: 'rename', entity: 'artboard', id: original.value.id, value: { name: 'Renamed primary canvas view' } }, applySchema);
  receipt = await design.client.operation('design_mutate_topology', { workingCopyId, operationId: randomUUID(), expectedRevision: receipt.contentRevision, kind: 'move', entity: 'artboard', id: original.value.id, value: { position: { x: 240, y: 80 }, order: 3 } }, applySchema);
  const moved = await design.client.operation('design_get_context', { workingCopyId, detail: 'topology' }, topologyContextSchema);
  const movedBoard = moved.topology.artboards.find(({ value }) => value.id === original.value.id);
  expect(movedBoard?.path).toBe(original.path);
  expect(movedBoard?.value).toMatchObject({ id: original.value.id, name: 'Renamed primary canvas view', position: { x: 240, y: 80 }, order: 3 });
  expect(await readFile(join(design.projectRoot, 'components/button/button.css'), 'utf8')).toBe(cssBefore);
  receipt = await design.client.operation('design_mutate_topology', { workingCopyId, operationId: randomUUID(), expectedRevision: receipt.contentRevision, kind: 'duplicate', entity: 'artboard', id: original.value.id }, applySchema);
  const duplicated = await design.client.operation('design_get_context', { workingCopyId, detail: 'topology' }, topologyContextSchema);
  const oldIds = new Set(before.topology.artboards.map(({ value }) => value.id));
  const copies = duplicated.topology.artboards.filter(({ value }) => !oldIds.has(value.id));
  expect(copies).toHaveLength(1);
  const copy = copies[0];
  if (!copy) throw new Error('Artboard duplication omitted new descriptor');
  expect(copy.value.entrypoint.kind).toBe(original.value.entrypoint.kind);
  expect(copy.value.entrypoint.path).not.toBe(original.value.entrypoint.path);
  const forkedSource = await readFile(join(design.projectRoot, copy.value.entrypoint.path), 'utf8');
  expect(forkedSource).toContain('Start your workspace');
  const copyComments = await design.client.operation('design_list_comments', { workingCopyId, artboardId: copy.value.id }, commentsSchema);
  expect(copyComments.threads).toHaveLength(0);
  const deleted = await design.client.operation('design_mutate_topology', { workingCopyId, operationId: randomUUID(), expectedRevision: receipt.contentRevision, kind: 'delete', entity: 'artboard', id: original.value.id }, applySchema);
  const query = { workingCopyId, threadId: thread.id, waitForOriginals: false };
  expect((await design.client.operation('design_list_comments', query, commentsSchema)).threads).toHaveLength(0);
  const trash = await design.client.operation('design_list_trash', { workingCopyId }, trashListSchema);
  const entry = trash.items.find(item => item.entityId === original.value.id);
  if (!entry) throw new Error('Deleted artboard is missing from trash');
  await design.client.operation('design_restore_entity', {
    workingCopyId, trashId: entry.trashId, operationId: randomUUID(), expectedRevision: deleted.contentRevision,
    expectedVisibilityVersion: trash.visibilityVersion, expectedVersion: entry.version,
  }, restoreEntityResultSchema);
  const listed = await design.client.operation('design_list_comments', query, commentsSchema);
  const preserved = listed.threads[0];
  expect(preserved?.thread.status).toBe('open');
  expect(preserved?.thread.target.artboardId).toBe(original.value.id);
});
