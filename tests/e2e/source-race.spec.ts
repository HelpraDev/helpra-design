import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { manifestSchema } from '../../src/contracts/project.js';
import { test, expect, fileChange } from './fixture.js';
import { applySchema, contextSchema } from './schemas.js';
import { createComment, threadSchema } from './comments.js';

test('concurrent source writes return conflict and diff; replay is idempotent; snapshots restore only source', async ({ design }) => {
  const original = await readFile(join(design.projectRoot, 'design.manifest.json'), 'utf8');
  const requests = await Promise.all(['First writer', 'Second writer'].map(async (name) => ({
    workingCopyId: design.workingCopyId,
    operationId: randomUUID(),
    expectedRevision: design.contentRevision,
    changes: [await fileChange(design.projectRoot, 'design.manifest.json', (source) => JSON.stringify({ ...manifestSchema.parse(JSON.parse(source)), name }, null, 2))],
    changeScope: { kind: 'project' },
  })));
  const responses = await Promise.all(requests.map((input) => design.client.request('/api/operations/design_apply_changes', input)));
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  const winner = responses.findIndex((response) => response.status === 200);
  const successfulResponse = responses[winner];
  const successfulInput = requests[winner];
  const losingResponse = responses.find((response) => response.status === 409);
  if (!successfulResponse || !successfulInput || !losingResponse) throw new Error('Expected exactly one successful source writer');
  const receipt = z.object({ ok: z.literal(true), data: applySchema }).parse(await successfulResponse.json()).data;
  const conflict = z.object({ ok: z.literal(false), error: z.object({ code: z.literal('source_conflict'), details: z.object({ currentRevision: z.string(), diff: z.array(z.object({ path: z.string() }).passthrough()).min(1) }).passthrough() }) }).parse(await losingResponse.json());
  expect(conflict.error.details.currentRevision).toBe(receipt.contentRevision);
  expect(conflict.error.details.diff.map((file) => file.path)).toContain('design.manifest.json');
  const after = await readFile(join(design.projectRoot, 'design.manifest.json'), 'utf8');
  expect(after).toBe(successfulInput.changes[0]?.content);
  const replay = await design.client.operation('design_apply_changes', successfulInput, applySchema);
  expect(replay.contentRevision).toBe(receipt.contentRevision);
  expect(await readFile(join(design.projectRoot, 'design.manifest.json'), 'utf8')).toBe(after);
  await mkdir(join(design.projectRoot, '.system/review'), { recursive: true });
  const reviewPath = join(design.projectRoot, '.system/review/acceptance-preservation.txt');
  await writeFile(reviewPath, 'Review metadata created after source snapshot');
  const restored = await design.client.operation('design_restore_snapshot', { workingCopyId: design.workingCopyId, snapshotRevision: receipt.beforeSnapshot, expectedRevision: receipt.contentRevision }, applySchema);
  expect(restored.contentRevision).toBe(design.contentRevision);
  expect(await readFile(join(design.projectRoot, 'design.manifest.json'), 'utf8')).toBe(original);
  expect(await readFile(reviewPath, 'utf8')).toBe('Review metadata created after source snapshot');
  const context = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
  expect(context.contentRevision).toBe(design.contentRevision);
});

test('stored contradictory requirements on different canvases block writes even when caller omits a thread', async ({ design }) => {
  const first = await createComment(design, 'artboard-landing-desktop');
  const second = await createComment(design, 'artboard-admin-desktop');
  const versioned = await design.client.operation('design_reply_comment', { workingCopyId: design.workingCopyId, threadId: first.id, expectedThreadVersion: first.threadVersion, body: 'Use radius 8.', requirements: [{ property: 'borderRadius', value: 8 }] }, threadSchema);
  await design.client.operation('design_reply_comment', { workingCopyId: design.workingCopyId, threadId: second.id, expectedThreadVersion: second.threadVersion, body: 'Use radius 12.', requirements: [{ property: 'borderRadius', value: 12 }] }, threadSchema);
  const path = 'components/button/button.css';
  const before = await readFile(join(design.projectRoot, path), 'utf8');
  const change = await fileChange(design.projectRoot, path, (source) => source + '\n.hd-button[data-component-variant="primary"]{border-radius:8px}\n');
  const rejected = await design.agent.failure('design_apply_changes', {
    workingCopyId: design.workingCopyId,
    operationId: randomUUID(),
    expectedRevision: design.contentRevision,
    changes: [change],
    changeScope: { kind: 'variant', componentId: 'component-button', variant: 'primary', property: 'borderRadius' },
    threadRefs: [{ threadId: first.id, threadVersion: versioned.threadVersion }],
    requirements: [{ property: 'borderRadius', value: 8, threadId: first.id, threadVersion: versioned.threadVersion }],
  }, 409, ['requirement_conflict']);
  const details = z.object({ conflicts: z.array(z.object({ property: z.string(), threadIds: z.array(z.string()), values: z.array(z.unknown()) })) }).passthrough().parse(rejected.details);
  const conflict = details.conflicts.find((item) => item.property === 'borderRadius');
  expect(conflict?.threadIds).toEqual(expect.arrayContaining([first.id, second.id]));
  expect(conflict?.values).toEqual(expect.arrayContaining([8, 12]));
  expect(await readFile(join(design.projectRoot, path), 'utf8')).toBe(before);
  const after = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
  expect(after.contentRevision).toBe(design.contentRevision);
});
