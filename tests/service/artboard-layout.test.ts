import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import type { OperationInput } from '../../src/contracts/operations.js';
import { artboardSchema } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import * as paths from '../../src/project/paths.js';
import * as revisions from '../../src/project/revisions.js';
import { readSourceView } from '../../src/project/source-view.js';
import { createService } from '../../src/service/index.js';
import { largeCatalog } from '../performance/catalog-fixture.js';

const human = { kind: 'human', trustedLocal: true } as const;
const firstId = 'artboard-landing-desktop';
type Batch = OperationInput<'design_batch_topology'>;
function moves(ids: readonly string[], x: number): Batch['steps'] {
  return ids.map((id, index) => ({ kind: 'move', entity: 'artboard', id, value: { position: { x: x + 696 * index, y: 0 } } }));
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'helpra-layout-test-'));
  const root = join(directory, 'project');
  await createDemoProject(root);
  const service = await createService({ stateDir: join(directory, 'state'), controlPort: 0, previewPort: 0 });
  return { root, service, close: async () => {
    try { await service.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  } };
}

test('local coordinate batches update two descriptors without scans or preview invalidations', async () => {
  const { root, service, close } = await fixture();
  const scan = vi.spyOn(revisions, 'scanRevision');
  const snapshot = vi.spyOn(revisions, 'ensureRevisionSnapshot');
  try {
    await largeCatalog(root, 480, 96);
    const { workspace, operations } = service;
    const { workingCopyId, contentRevision } = await workspace.openProject({ rootPath: root });
    const fullWrite = vi.spyOn(workspace, 'applyFiles');
    const events = vi.fn();
    workspace.onChange(events);
    const ids = [firstId, 'artboard-perf-1'];
    const files = [0, 1].map(index => `canvases/landing/pages/perf-0/artboards/frame-${index}/artboard.json`);
    const first = { workingCopyId, expectedRevision: contentRevision, operationId: 'layout-first', steps: moves(ids, 400) };
    scan.mockClear();
    snapshot.mockClear();
    const start = performance.now();
    const saved = await operations.execute('design_batch_topology', first, human);
    const firstMs = Math.round(performance.now() - start);
    if (!saved.ok) throw new Error(saved.error.message);
    const second = { ...first, operationId: 'layout-second', expectedRevision: saved.data.contentRevision, steps: moves(ids, 600) };
    const nextStart = performance.now();
    const next = await operations.execute('design_batch_topology', second, human);
    const nextMs = Math.round(performance.now() - nextStart);
    if (!next.ok) throw new Error(next.error.message);
    expect(next.data).toMatchObject({ previousRevision: saved.data.contentRevision, changedPaths: files, impact: { artboardIds: [] } });
    expect(await operations.execute('design_batch_topology', first, human)).toEqual(saved);
    expect(await operations.execute('design_batch_topology', { ...first, steps: moves(ids, 800) }, human))
      .toMatchObject({ ok: false, error: { code: 'operation_conflict' } });
    expect(fullWrite).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(events.mock.calls).toEqual([saved.data, next.data].map(data => [expect.objectContaining({
      type: 'project-changed', contentRevision: data.contentRevision, changedPaths: files,
      appearanceUpdates: data.artboardPositions,
    })]));
    expect((await workspace.revision(workingCopyId)).contentRevision).toBe(next.data.contentRevision);
    console.info(`Two-descriptor layout commits on 480 frames and 96 MiB of assets (ms): ${firstMs}, ${nextMs}`);
  } finally {
    scan.mockRestore();
    snapshot.mockRestore();
    await close();
  }
});

test('a failed second descriptor write rolls back the group and readers see the complete layout', async () => {
  const { root, service, close } = await fixture();
  const files = ['desktop', 'mobile'].map(kind => `canvases/landing/pages/main/artboards/${kind}/artboard.json`);
  const readPositions = vi.fn(async () => Promise.all(files.map(async path =>
    artboardSchema.parse(JSON.parse(await readFile(join(root, path), 'utf8'))).position)));
  const original = await readPositions();
  readPositions.mockClear();
  const write = paths.atomicProjectWrite;
  let observed: ReturnType<typeof readPositions> | undefined;
  const writer = vi.spyOn(paths, 'atomicProjectWrite').mockImplementation(async (...args) => {
    if (args[1] !== files[1]) return write(...args);
    observed = readSourceView(root, readPositions, async () => original);
    await delay(30);
    if (readPositions.mock.calls.length) throw new Error('Reader opened a partial layout');
    throw new Error('Second descriptor write failed');
  });
  try {
    const { workspace, operations } = service;
    const { workingCopyId, contentRevision } = await workspace.openProject({ rootPath: root });
    const result = await operations.execute('design_batch_topology', {
      workingCopyId, expectedRevision: contentRevision, operationId: 'layout-rollback',
      steps: moves([firstId, 'artboard-landing-mobile'], 400),
    }, human);
    expect(result).toMatchObject({ ok: false });
    expect(observed).toBeDefined();
    expect(await observed).toEqual(original);
    expect(await readPositions()).toEqual(original);
    expect((await workspace.revision(workingCopyId)).contentRevision).toBe(contentRevision);
  } finally {
    writer.mockRestore();
    await close();
  }
});
