import { access, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { ResourceStore } from '../../src/render/resources.js';
import { renderHarness } from './harness.js';

function latch(): { promise: Promise<void>; release(): void } {
 let release = (): void => undefined;
 const promise = new Promise<void>((resolve) => { release = resolve; });
 return { promise, release };
}
async function expectDraining(close: Promise<void>): Promise<void> {
 let settled = false;
 void close.then(() => { settled = true; });
 await setImmediate();
 expect(settled, 'close must wait for the deliberately blocked admitted job').toBe(false);
}

describe('renderer shutdown drains admitted work', () => {
 it('waits for render preflight that has not reached the deduplicated build map', async () => {
  const h = await renderHarness(), entered = latch(), release = latch();
  const revision = h.workspace.revision.bind(h.workspace);
  const spy = vi.spyOn(h.workspace, 'revision').mockImplementation(async (id) => { entered.release(); await release.promise; return revision(id); });
  const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
  const job = h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
  try {
   await entered.promise;
   const closing = h.renderer.close();
   expect(h.renderer.close()).toBe(closing);
   await expectDraining(closing);
   await expect(h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id })).rejects.toMatchObject({ code: 'service_unavailable' });
   release.release();
   const record = await job; await closing;
   expect(record.status).toBe('ready');
   expect(JSON.parse(await readFile(path.join(h.dir, 'renderer/renders', `${record.renderId}.json`), 'utf8'))).toMatchObject({ status: 'ready' });
  } finally { release.release(); await job.catch(() => undefined); spy.mockRestore(); await h.close(); }
  await expect(access(h.dir)).rejects.toThrow();
 });
 it('waits until capture metadata is durably saved after Chromium has finished the screenshot', async () => {
  const h = await renderHarness(), entered = latch(), release = latch();
  const original = ResourceStore.prototype.saveCapture;
  const spy = vi.spyOn(ResourceStore.prototype, 'saveCapture').mockImplementation(async function (this: ResourceStore, capture) { entered.release(); await release.promise; return original.call(this, capture); });
  const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
  const job = h.renderer.captureArtboard({ workingCopyId: h.project.workingCopyId, artboardId: board.id, viewport: { width: 200, height: 150 } });
  try {
   await entered.promise;
   const closing = h.renderer.close(); await expectDraining(closing);
   await expect(h.renderer.captureArtboard({ workingCopyId: h.project.workingCopyId, artboardId: board.id })).rejects.toMatchObject({ code: 'service_unavailable' });
   release.release();
   const capture = await job; await closing;
   expect(JSON.parse(await readFile(path.join(h.dir, 'renderer/resources', `${capture.id}.capture.json`), 'utf8'))).toMatchObject({ id: capture.id, width: 200, height: 150 });
  } finally { release.release(); await job.catch(() => undefined); spy.mockRestore(); await h.close(); }
  await expect(access(h.dir)).rejects.toThrow();
 });
 it('waits for project export and resource writes beyond render completion', async () => {
  const h = await renderHarness(), entered = latch(), release = latch();
  const write = h.workspace.writeExport.bind(h.workspace);
  const spy = vi.spyOn(h.workspace, 'writeExport').mockImplementation(async (id, name, bytes) => { entered.release(); await release.promise; return write(id, name, bytes); });
  const job = h.renderer.exportProject({ workingCopyId: h.project.workingCopyId, format: 'source', scope: { kind: 'project' } });
  try {
   await entered.promise;
   const closing = h.renderer.close(); await expectDraining(closing);
   release.release();
   const result = await job; await closing;
   expect(result.files).toHaveLength(1);
   expect((await readFile(path.join(h.dir, 'renderer/resources', `${result.files[0]?.resource.id}.bin`))).byteLength).toBeGreaterThan(0);
   expect(JSON.parse(await readFile(path.join(h.root, 'exports', result.id, 'export.json'), 'utf8'))).toMatchObject({ id: result.id });
  } finally { release.release(); await job.catch(() => undefined); spy.mockRestore(); await h.close(); }
  await expect(access(h.dir)).rejects.toThrow();
 });
 it('rejects new work immediately when close starts before any job', async () => {
  const h = await renderHarness();
  try {
   const closing = h.renderer.close();
   await expect(h.renderer.exportProject({ workingCopyId: h.project.workingCopyId, format: 'source', scope: { kind: 'project' } })).rejects.toMatchObject({ code: 'service_unavailable' });
   await closing;
   await rm(path.join(h.dir, 'renderer'), { recursive: true, force: true });
  } finally { await h.close(); }
 });
});
