import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serverFixture } from './server-harness.js';
import { createService } from '../../src/service/index.js';
import { historyPrefix } from '../../src/project/revisions.js';

afterAll(() => vi.restoreAllMocks());
let fixture: Awaited<ReturnType<typeof serverFixture>>;
beforeAll(async () => { fixture = await serverFixture(); }, 30_000);
afterAll(async () => { if (fixture) await rm(fixture.directory, { recursive: true, force: true }); });

test('published open and comment refresh use the verified saved generation without live source scans', async () => {
 const service = await createService(fixture);
 try {
  const copy = (await service.workspace.listWorkingCopies()).find(item => item.projectId === fixture.business.projectId);
  if (!copy) throw new Error('Missing Business');
  const live = vi.spyOn(service.workspace, 'getProjectRevision').mockRejectedValue(new Error('No live scan in a published read'));
  const revision = vi.spyOn(service.workspace, 'revision').mockRejectedValue(new Error('No live scan in a published read'));
  const actor = { kind: 'human' as const, trustedLocal: false };
  const first = await service.operations.execute('design_get_context', { workingCopyId: copy.workingCopyId, detail: 'topology', limit: 1 }, actor);
  expect(first).toMatchObject({ ok: true, data: { contentRevision: fixture.business.contentRevision } });
  if (!first.ok || !first.data.nextCursor) throw new Error('Expected paged topology');
  expect(await service.operations.execute('design_get_context', { workingCopyId: copy.workingCopyId, detail: 'topology', cursor: first.data.nextCursor, limit: 200 }, actor)).toMatchObject({ ok: true, data: { contentRevision: fixture.business.contentRevision } });
  expect(await service.operations.execute('design_list_comments', { workingCopyId: copy.workingCopyId }, actor)).toMatchObject({ ok: true, data: { contentRevision: fixture.business.contentRevision, threads: [] } });
  expect(live).not.toHaveBeenCalled(); expect(revision).not.toHaveBeenCalled();
  live.mockRestore(); revision.mockRestore();
  // A warm request cannot turn changed saved descriptor bytes into a successful cached topology.
  const file = path.join(fixture.roots.business, historyPrefix(fixture.business.contentRevision), 'files/canvases/landing/canvas.json');
  const original = await readFile(file);
  try {
   await writeFile(file, 'corrupt saved topology');
   expect(await service.operations.execute('design_get_context', { workingCopyId: copy.workingCopyId, detail: 'topology' }, actor)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  } finally { await writeFile(file, original); }
  const source = path.join(fixture.roots.business, 'src/coverage-samples.html');
  const originalSource = await readFile(source);
  try {
   await writeFile(source, 'changed published source');
   await vi.waitFor(async () => {
    expect(await service.operations.execute('design_get_context', { workingCopyId: copy.workingCopyId, detail: 'topology' }, actor)).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
   }, { timeout: 3000 });
  } finally { await writeFile(source, originalSource); }
 } finally { await service.close(); }
}, 30000);
