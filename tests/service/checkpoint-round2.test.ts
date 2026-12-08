import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { expect, test, vi } from 'vitest';
import { CheckpointMaintenance } from '../../src/project/checkpoint-maintenance.js';
import { CheckpointDirectories, registeredDirectoryIdentity, withCheckpointDirectories } from '../../src/project/checkpoint-directories.js';
import { readCheckpointRotations } from '../../src/project/snapshot-retention.js';
import { LocalRegistry } from '../../src/project/registry.js';
import { createDemoProject } from '../../src/project/index.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { maintainCheckpointHistory } from '../../src/project/snapshot-capacity.js';
import { createService } from '../../src/service/index.js';
import { jsonByteBound, TOPOLOGY_PAGE_BYTES } from '../../src/service/topology-page-budget.js';
import { artboardSchema, pageSchema } from '../../src/contracts/project.js';
import { DesignError } from '../../src/contracts/common.js';

const human = { kind: 'human', trustedLocal: true } as const;
const mib = 1024 * 1024;

async function owned() {
  const base = await mkdtemp(join(tmpdir(), 'helpra-retention-round2-'));
  const root = join(base, 'project');
  await createDemoProject(root);
  const state = join(base, 'state');
  const service = await createService({ stateDir: state, controlPort: 0, previewPort: 0 });
  const project = await service.workspace.openProject({ rootPath: root });
  return { ...service, ...project, root, base, state, clean: async () => { await service.close(); await rm(base, { recursive: true, force: true }); } };
}

test('JSON byte admission matches serialized UTF-8 including escaping and lone surrogates', () => {
  const value = { latin: 'Az', cyrillic: 'Привет', escaped: '\\"\t\n\u0000', pairs: '🙂', unpaired: '\ud800', array: [true, false, null, -2, undefined], skip: undefined };
  expect(jsonByteBound(value, 10_000)).toBe(Buffer.byteLength(JSON.stringify(value)));
});

test.each(['notes', 'import', 'oversized'] as const)('valid topology headers paginate for %s metadata', async kind => {
  const fixture = await owned();
  const { root, workspace, workingCopyId, operations } = fixture;
  try {
    const pageFile = join(root, 'canvases/landing/pages/main/page.json');
    const boardFile = join(dirname(pageFile), 'artboards/desktop/artboard.json');
    const board = artboardSchema.parse(JSON.parse(await readFile(boardFile, 'utf8')));
    const page = pageSchema.parse(JSON.parse(await readFile(pageFile, 'utf8')));
    const artboardPaths = Array.from({ length: 244 }, (_, index) => `canvases/landing/pages/main/artboards/desktop/test-${index}.json`);
    await Promise.all(artboardPaths.map((path, index) => writeFile(join(root, path), JSON.stringify({ ...board, id: `artboard-pagination-${index}` }))));
    const annotations = Array.from({ length: kind === 'oversized' ? 34 : 6 }, (_, index) => ({
      id: `note-${index}`, kind: 'note', position: { x: index, y: index }, width: 200, text: 'a'.repeat(kind === 'oversized' ? 16_000 : 15_000),
      fontSize: 16, weight: 400, italic: false, textColor: '#112233', noteFill: '#445566',
    }));
    const descriptor = JSON.stringify(pageSchema.parse({
      ...page, artboardPaths,
      annotations: kind === 'import' ? undefined : annotations,
      extensions: kind === 'import' ? { importMetadata: 'a'.repeat(72_000) } : undefined,
    }));
    expect(Buffer.byteLength(descriptor)).toBeGreaterThan(kind === 'oversized' ? TOPOLOGY_PAGE_BYTES : 85_000);
    await writeFile(pageFile, descriptor);
    const { contentRevision } = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, contentRevision);
    let cursor: string | undefined;
    let matched = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const next = await operations.execute('design_get_context', { workingCopyId, detail: 'topology', limit: 1, cursor }, human);
      if (!next.ok) throw new Error(next.error.code + ': ' + next.error.message);
      expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(TOPOLOGY_PAGE_BYTES);
      cursor = next.data.nextCursor;
      const header = next.data.topology?.pages.find(entry => entry.value.id === page.id);
      if (!header) continue;
      matched = true;
      expect(cursor).toBeDefined();
      if (kind === 'notes') expect(header.value.annotations).toEqual(annotations);
      if (kind === 'import') expect(header.value.extensions?.importMetadata).toBe('a'.repeat(72_000));
      if (kind === 'oversized') {
        expect(header.value.annotations).toBeUndefined();
        expect(next.data.warnings).toContainEqual(expect.objectContaining({ code: 'topology_metadata_omitted' }));
      }
      break;
    }
    expect(matched).toBe(true);
    expect(await operations.execute('design_get_context', { workingCopyId, detail: 'topology', limit: 1, cursor }, human))
      .toMatchObject({ ok: true, data: { nextCursor: expect.any(String) } });
  } finally { await fixture.clean(); }
}, 45_000);

test('cold topology rejects an oversized descriptor before reading and parsing its bytes', async () => {
  const fixture = await owned();
  try {
    const filename = join(fixture.root, 'canvases/landing/pages/main/page.json');
    await writeFile(filename, Buffer.alloc(4 * mib + 1, 0x7b));
    expect(await fixture.operations.execute('design_get_context', { workingCopyId: fixture.workingCopyId, detail: 'topology' }, human))
      .toMatchObject({ ok: false, error: { code: 'resource_limit' } });
  } finally { await fixture.clean(); }
});

test('a detach batch aborts when the live source switches back to a candidate checkpoint', async () => {
  const fixture = await owned();
  const { root, workspace, workingCopyId } = fixture;
  try {
    const path = join(root, 'src', 'switched.html');
    await writeFile(path, '<p>Revision A</p>');
    const a = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, a.contentRevision, { automatic: true });
    const history = join(root, historyPrefix(a.contentRevision));
    await writeFile(join(history, 'allocated.bin'), Buffer.alloc(455 * mib, 0x20));
    await writeFile(path, '<p>Revision B</p>');
    const b = await workspace.revision(workingCopyId);
    const verify = vi.fn(async () => {
      if ((await workspace.revision(workingCopyId)).contentRevision !== b.contentRevision) throw new DesignError('writer_busy', 'Source switched');
    });
    await expect(maintainCheckpointHistory({
      root, currentRevision: b.contentRevision, identity: await registeredDirectoryIdentity(root), verifyCurrent: verify,
      lockSourceForBatch: async run => { await writeFile(path, '<p>Revision A</p>'); return run(); },
    })).rejects.toMatchObject({ code: 'writer_busy' });
    expect(verify).toHaveBeenCalled();
    expect((await workspace.revision(workingCopyId)).contentRevision).toBe(a.contentRevision);
    expect((await lstat(history)).isDirectory()).toBe(true);
  } finally { await fixture.clean(); }
}, 30_000);

test('legacy boot persists directory identity and explicit same-path reopen rebinds it', async () => {
  const fixture = await owned();
  const registryFile = join(fixture.state, 'registry.json');
  try {
    await fixture.close();
    const config = JSON.parse(await readFile(registryFile, 'utf8')) as { entries: { workingCopyId: string; checkpointIdentity?: unknown }[] };
    const record = config.entries[0]!;
    delete record.checkpointIdentity;
    await writeFile(registryFile, JSON.stringify(config));
    const manifestFile = join(fixture.root, 'design.manifest.json');
    const manifest = await readFile(manifestFile);
    await writeFile(manifestFile, JSON.stringify({ ...JSON.parse(manifest.toString()), projectId: 'unverified-root' }));
    const unverified = new LocalRegistry(fixture.state);
    await unverified.load();
    expect(unverified.find(record.workingCopyId)?.rootPath).toBe(fixture.root);
    expect(unverified.checkpointIdentity(record.workingCopyId)).toBeUndefined();
    expect(JSON.parse(await readFile(registryFile, 'utf8')).entries[0]).not.toHaveProperty('checkpointIdentity');
    await writeFile(manifestFile, manifest);
    const registry = new LocalRegistry(fixture.state);
    await registry.load();
    const original = await registeredDirectoryIdentity(fixture.root);
    expect(registry.checkpointIdentity(record.workingCopyId)).toEqual(original);
    expect(JSON.parse(await readFile(registryFile, 'utf8')).entries[0].checkpointIdentity).toEqual(original);
    await rename(fixture.root, join(fixture.base, 'first-root'));
    await createDemoProject(fixture.root);
    const replacement = await registeredDirectoryIdentity(fixture.root);
    expect(replacement).not.toEqual(original);
    const reopened = await createService({ stateDir: fixture.state, controlPort: 0, previewPort: 0 });
    try {
      expect((await reopened.workspace.openProject({ rootPath: fixture.root })).workingCopyId).toBe(record.workingCopyId);
      expect(JSON.parse(await readFile(registryFile, 'utf8')).entries[0].checkpointIdentity).toEqual(replacement);
    } finally { await reopened.close(); }
  } finally { await fixture.clean(); }
});

test('handle-bound rotation detaches and erases owned history, rejects swapped history and never follows a symlink', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'helpra-bound-directory-'));
  const root = join(directory, 'root'), history = join(root, '.system', 'history'), candidate = 'a'.repeat(64);
  const outside = join(directory, 'outside');
  try {
    await mkdir(join(history, candidate), { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, 'sentinel'), 'untouched');
    const rootIdentity = await registeredDirectoryIdentity(root);
    await withCheckpointDirectories(root, rootIdentity, async tree => {
      const identity = await tree.identity(candidate);
      const quarantine = await tree.detach(candidate, identity);
      await symlink(outside, join(history, quarantine, 'nested'), 'junction');
      await tree.discard(await tree.retire(quarantine, identity), identity);
      expect(await readdir(history)).toEqual([]);
      expect(await readFile(join(outside, 'sentinel'), 'utf8')).toBe('untouched');
      await mkdir(join(history, candidate));
      const nextIdentity = await tree.identity(candidate);
      await rename(history, join(root, '.system', 'saved-history'));
      await symlink(outside, history, 'junction');
      await expect(tree.detach(candidate, nextIdentity)).rejects.toMatchObject({ code: 'symlink_escape' });
      expect(await readFile(join(outside, 'sentinel'), 'utf8')).toBe('untouched');
      await rm(history);
      await mkdir(join(history, candidate), { recursive: true });
      await expect(tree.detach(candidate, nextIdentity)).rejects.toMatchObject({ code: 'symlink_escape' });
      expect(await readdir(history)).toEqual([candidate]);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('maintenance runs a newly requested revision after A and cancels pending cooldown work on close', async () => {
  const scheduler = new CheckpointMaintenance(25);
  const attempts: (string | undefined)[] = [];
  let resume = () => {};
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const run = async (revision?: string) => {
    attempts.push(revision);
    if (revision === 'A') await waiting;
    return 'saved' as const;
  };
  try {
    scheduler.schedule('project', 'A', run);
    await vi.waitFor(() => expect(attempts).toEqual(['A']));
    scheduler.schedule('project', 'B', run);
    resume();
    await vi.waitFor(() => expect(attempts).toEqual(['A', 'B']));
    scheduler.schedule('project', 'pending', run);
  } finally { resume(); await scheduler.close(); }
  expect(attempts).toEqual(['A', 'B']);
});

test('local ZIP keeps rollback provenance through extraction, rotation and restore', async () => {
  const fixture = await owned();
  const { root, workspace, operations, workingCopyId } = fixture;
  try {
    const before = await workspace.revision(workingCopyId);
    const applied = await operations.execute('design_apply_changes', {
      workingCopyId, operationId: randomUUID(), expectedRevision: before.contentRevision, changeScope: { kind: 'project' },
      changes: [{ path: 'src/archived.html', expectedHash: null, content: '<p>Archive transaction</p>' }],
    }, human);
    if (!applied.ok) throw new Error(applied.error.message);
    const exported = await operations.execute('design_export', { workingCopyId, format: 'source', scope: { kind: 'project' } }, human);
    if (!exported.ok || !exported.data.files[0]) throw new Error('Local ZIP export failed');
    const response = await fetch(fixture.controlOrigin + exported.data.files[0].resource.url,
      { headers: { Authorization: `Bearer ${fixture.token}` } });
    expect(response.status).toBe(200);
    const members = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const copy = join(fixture.base, 'archive-project');
    for (const [file, bytes] of Object.entries(members)) {
      await mkdir(dirname(join(copy, file)), { recursive: true });
      await writeFile(join(copy, file), bytes);
    }
    expect(members[`${historyPrefix(applied.data.afterSnapshot)}/rollback-checkpoint.json`]).toBeDefined();
    expect(members[`${historyPrefix(before.contentRevision)}/rollback-checkpoint.json`]).toBeDefined();
    const opened = await workspace.openProject({ rootPath: copy });
    for (let index = 0; index < 21; index++) {
      await writeFile(join(copy, 'src/archived.html'), `<p>Later revision ${index}</p>`);
      const revision = await workspace.revision(opened.workingCopyId);
      await workspace.ensureSnapshot(opened.workingCopyId, revision.contentRevision, { automatic: true });
    }
    const current = await workspace.revision(opened.workingCopyId);
    expect(await operations.execute('design_restore_snapshot', { workingCopyId: opened.workingCopyId,
      snapshotRevision: applied.data.afterSnapshot, expectedRevision: current.contentRevision }, human)).toMatchObject({
      ok: true, data: { contentRevision: applied.data.afterSnapshot },
    });
    expect(await readFile(join(copy, 'src/archived.html'), 'utf8')).toBe(await readFile(join(root, 'src/archived.html'), 'utf8'));
  } finally { await fixture.clean(); }
}, 60_000);

test.each(['darwin', 'win32'])('rotation fails closed without a directory-handle backend on %s', async platform => {
  const root = await mkdtemp(join(tmpdir(), 'helpra-unsupported-rotation-'));
  const property = Object.getOwnPropertyDescriptor(process, 'platform');
  const history = join(root, '.system/history');
  try {
    await mkdir(history, { recursive: true });
    await writeFile(join(history, 'sentinel'), 'owned');
    const identity = await registeredDirectoryIdentity(root);
    const action = vi.fn();
    Object.defineProperty(process, 'platform', { ...property, value: platform });
    await expect(withCheckpointDirectories(root, identity, action)).rejects.toMatchObject({ code: 'export_storage_busy' });
    expect(action).not.toHaveBeenCalled();
    expect(await readFile(join(history, 'sentinel'), 'utf8')).toBe('owned');
  } finally {
    if (property) Object.defineProperty(process, 'platform', property);
    await rm(root, { recursive: true, force: true });
  }
});

test('post-detach witness restores a snapshot that became current during quarantine', async () => {
  const fixture = await owned();
  const { root, workspace, workingCopyId } = fixture;
  const change = join(root, 'src', 'quarantine-race.html');
  const sourceA = '<p>Revision A</p>';
  const originalDetach = CheckpointDirectories.prototype.detach;
  try {
    await writeFile(change, sourceA);
    const a = await workspace.revision(workingCopyId);
    await workspace.ensureSnapshot(workingCopyId, a.contentRevision, { automatic: true });
    const directory = join(root, historyPrefix(a.contentRevision));
    const allocation = await open(join(directory, 'allocation.bin'), 'wx');
    try { await allocation.truncate(455 * mib); } finally { await allocation.close(); }
    await writeFile(change, '<p>Revision B</p>');
    const b = await workspace.revision(workingCopyId);
    const detach = vi.spyOn(CheckpointDirectories.prototype, 'detach').mockImplementationOnce(async function (this: CheckpointDirectories, ...args) {
      await writeFile(change, sourceA);
      return originalDetach.call(this, ...args);
    });
    const verifyCurrent = vi.fn(async () => {
      if ((await workspace.revision(workingCopyId)).contentRevision !== b.contentRevision) {
        expect(await readdir(dirname(directory))).toContainEqual(expect.stringMatching(/^pending-detached-/));
        throw new DesignError('writer_busy', 'Source changed during detach');
      }
    });
    await expect(maintainCheckpointHistory({
      root, identity: await registeredDirectoryIdentity(root), currentRevision: b.contentRevision, verifyCurrent,
    })).rejects.toMatchObject({ code: 'writer_busy' });
    expect(detach).toHaveBeenCalledTimes(1);
    expect(verifyCurrent).toHaveBeenCalledTimes(2);
    expect(await readFile(join(directory, 'files/src/quarantine-race.html'), 'utf8')).toBe(sourceA);
    expect(await readCheckpointRotations(root)).not.toContain(a.contentRevision);
    expect((await readdir(dirname(directory))).some(name => name.startsWith('pending-'))).toBe(false);
  } finally { vi.restoreAllMocks(); await fixture.clean(); }
});

test.each([true, false])('maintenance uses the latest observation A after A → B → A when the running A succeeds=%s', async succeeds => {
  const scheduler = new CheckpointMaintenance(10);
  const attempts: (string | undefined)[] = [];
  let resume = () => {};
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const run = async (revision?: string) => {
    attempts.push(revision);
    if (attempts.length !== 1) return 'saved' as const;
    await waiting;
    if (!succeeds) throw new DesignError('writer_busy', 'Live witness changed');
    return 'saved' as const;
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    scheduler.schedule('project', 'A', run);
    await vi.waitFor(() => expect(attempts).toEqual(['A']));
    scheduler.schedule('project', 'B', run);
    scheduler.schedule('project', 'A', run);
    resume();
    if (!succeeds) await vi.waitFor(() => expect(attempts).toEqual(['A', 'A']));
    else {
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(attempts).toEqual(['A']);
    }
  } finally { resume(); await scheduler.close(); warn.mockRestore(); }
});

async function protectHistory(fixture: Awaited<ReturnType<typeof owned>>) {
  const history = join(fixture.root, '.system/history');
  await mkdir(history, { recursive: true });
  const file = await open(join(history, 'legacy-allocation.bin'), 'wx');
  try { await file.truncate(513 * mib); } finally { await file.close(); }
}

function editorTopology(fixture: Awaited<ReturnType<typeof owned>>, contentRevision: string, offset: number) {
  return fetch(fixture.controlOrigin + '/api/editor/topology', {
    method: 'POST', headers: { Authorization: `Bearer ${fixture.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workingCopyId: fixture.workingCopyId, contentRevision, offset }),
  });
}

test('editor loads 190 imported artboards under storage pressure with a compact continuation', async () => {
  const fixture = await owned();
  const { root, operations, workingCopyId } = fixture;
  try {
    await protectHistory(fixture);
    const pageFile = join(root, 'canvases/landing/pages/main/page.json');
    const boardFile = join(dirname(pageFile), 'artboards/desktop/artboard.json');
    const template = artboardSchema.parse(JSON.parse(await readFile(boardFile, 'utf8')));
    const page = pageSchema.parse(JSON.parse(await readFile(pageFile, 'utf8')));
    const paths = Array.from({ length: 190 }, (_, index) => `canvases/landing/pages/main/artboards/desktop/import-${index}.json`);
    const imports = 'a'.repeat(322 * 1024);
    for (let index = 0; index < paths.length; index++) {
      await writeFile(join(root, paths[index]!), JSON.stringify({ ...template, id: `artboard-import-${index}`, extensions: { imports } }));
    }
    await writeFile(pageFile, JSON.stringify({ ...page, artboardPaths: paths }));
    const start = performance.now();
    const first = await operations.execute('design_get_context', { workingCopyId, detail: 'topology', limit: 200 }, human);
    if (!first.ok || !first.data.topology) throw new Error('Topology first page failed');
    expect(first.data.topologyIncomplete).toBe(true);
    expect(first.data.nextCursor).toBeUndefined();
    const offset = first.data.topology.canvases.length + first.data.topology.pages.length + first.data.topology.artboards.length;
    const response = await editorTopology(fixture, first.data.contentRevision, offset);
    expect(response.status).toBe(200);
    const content = await response.text();
    const next = JSON.parse(content);
    expect(Buffer.byteLength(content)).toBeLessThan(TOPOLOGY_PAGE_BYTES);
    expect(next.data.topologyIncomplete).toBeUndefined();
    expect(next.data.topology.artboards.every((entry: { value: { extensions?: unknown } }) => entry.value.extensions === undefined)).toBe(true);
    const all = [...first.data.topology.artboards, ...next.data.topology.artboards] as { value: { id: string } }[];
    expect(all.filter(({ value }) => value.id.startsWith('artboard-import-')).map(({ value }) => value.id))
      .toEqual(paths.map((_, index) => `artboard-import-${index}`));
    const elapsedMs = performance.now() - start;
    console.info(`Imported topology: 190 artboards in two pages, ${Math.round(elapsedMs)} ms`);
    expect(elapsedMs).toBeLessThan(2_000);
  } finally { await fixture.clean(); }
}, 20_000);

test.each(['size', 'hash', 'missing'] as const)('editor maps a live descriptor %s race to HTTP 409', async edit => {
  const fixture = await owned();
  const { workspace, root, workingCopyId } = fixture;
  const file = join(root, 'canvases/landing/pages/main/page.json');
  const openSnapshot = workspace.openSnapshot.bind(workspace);
  try {
    await protectHistory(fixture);
    await workspace.getProjectRevision(workingCopyId);
    const current = await workspace.revision(workingCopyId);
    const saved = await readFile(file, 'utf8');
    const spy = vi.spyOn(workspace, 'openSnapshot').mockImplementationOnce(async (...args) => {
      const reader = await openSnapshot(...args);
      expect(reader.record.available).toBe(false);
      if (edit === 'missing') await rm(file);
      else await writeFile(file, saved.replace('Overview', edit === 'size' ? 'Updated page name' : 'New plan'));
      return reader;
    });
    const response = await editorTopology(fixture, current.contentRevision, 1);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'source_conflict', details: { retryable: true } } });
    expect(spy).toHaveBeenCalledOnce();
  } finally { vi.restoreAllMocks(); await fixture.clean(); }
});
