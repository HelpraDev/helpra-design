import { reviewRequests } from './maintenance-http-fixture.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { manifestSchema } from '../../src/contracts/project.js';
import { CheckpointDirectories, registeredDirectoryIdentity, withCheckpointDirectories } from '../../src/project/checkpoint-directories.js';
import { CheckpointMaintenance, type CheckpointAdmission } from '../../src/project/checkpoint-maintenance.js';
import { createDemoProject } from '../../src/project/index.js';
import * as liveCache from '../../src/project/live-cache-verify.js';
import { liveStatStamp, verifyLiveSnapshot } from '../../src/project/live-cache-verify.js';
import { LiveTopologyInventory } from '../../src/project/live-topology-inventory.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { maintainCheckpointHistory } from '../../src/project/snapshot-capacity.js';
import { leaseCheckpoints, readCheckpointRotations, recordCheckpointRotations, withCheckpointRemovalLock, withCheckpointRetentionLock } from '../../src/project/snapshot-retention.js';
import { ProjectWorkspace } from '../../src/project/workspace.js';
import { createService } from '../../src/service/index.js';

vi.mock('node:fs/promises', { spy: true });
afterEach(() => vi.restoreAllMocks());

const pagePath = 'canvases/landing/pages/main/page.json';
const sourcePath = 'src/quarantine-witness.html';
const sourceA = '<p>Revision A</p>';
const sourceB = '<p>Revision B</p>';

async function createProject(start: 'http' | 'quiet') {
  const base = await fs.mkdtemp(join(tmpdir(), 'helpra-checkpoint-final-fence-'));
  const root = join(base, 'project');
  const stateDir = join(base, 'state');
  await createDemoProject(root);
  const service = start === 'http' ? await createService({ stateDir, controlPort: 0, previewPort: 0 }) : undefined;
  const workspace = service?.workspace ?? new ProjectWorkspace({ stateDir, watch: false });
  if (!service) await workspace.initialize();
  const opened = await workspace.openProject({ rootPath: root });
  return { root, base, workspace, service, ...opened, async close() {
    if (service) await service.close();
    else await workspace.close();
    await fs.rm(base, { recursive: true, force: true });
  } };
}

function topologyRequest(fixture: Awaited<ReturnType<typeof createProject>>, route: string, payload: object) {
  const { service } = fixture;
  if (!service) throw new Error('HTTP fixture required');
  return fetch(service.controlOrigin + route, {
    method: 'POST', headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workingCopyId: fixture.workingCopyId, ...payload }),
  });
}

function editorTopology(fixture: Awaited<ReturnType<typeof createProject>>, contentRevision: string) {
  return topologyRequest(fixture, '/api/editor/topology', { contentRevision, offset: 1 });
}

test('a warm live first page republishes its inventory after expiration', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const now = Date.now;
  let offset = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);
  const build = vi.spyOn(liveCache, 'buildLiveVerificationFromTrace');
  const project = await createProject('http');
  try {
    expect(build).toHaveBeenCalled();
    build.mockClear();
    offset += 15 * 60_000 + 1;
    const first = await topologyRequest(project, '/api/operations/design_get_context', { detail: 'topology', limit: 1 });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, data: { contentRevision: project.contentRevision, topologyIncomplete: true } });
    expect(build).not.toHaveBeenCalled();

    await fs.rename(join(project.root, pagePath), join(project.base, 'held-page.json'));
    const next = await editorTopology(project, project.contentRevision);
    expect(next.status).toBe(409);
    expect(await next.json()).toMatchObject({
      ok: false, error: { code: 'source_conflict', details: { retryable: true, path: pagePath } },
    });
  } finally { await project.close(); }
});

test.each([
  ['./utility', 'src/utility.ts'],
  ['./utility.js', 'src/utility.ts'],
  ['./utility', 'src/utility/index.ts'],
  ['./missing', undefined],
] as const)('editor classifies an unavailable import %s with previously resolved path %s', async (specifier, resolved) => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('http');
  const importer = join(project.root, 'src/client.tsx');
  const addImport = () => fs.appendFile(importer, `\nimport '${specifier}';\n`);
  try {
    if (resolved) {
      const filename = join(project.root, resolved);
      await fs.mkdir(dirname(filename), { recursive: true });
      await fs.writeFile(filename, 'export {};');
      await addImport();
      const { revision } = await project.workspace.getProjectRevision(project.workingCopyId, false);
      await fs.rename(filename, join(project.base, 'held-utility.ts'));
      const response = await editorTopology(project, revision.contentRevision);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        ok: false, error: { code: 'source_conflict', details: { retryable: true, path: resolved } },
      });
    } else {
      await addImport();
      const response = await editorTopology(project, project.contentRevision);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        ok: false, error: { code: 'missing_reference', details: { dependency: 'src/missing' } },
      });
    }
  } finally { await project.close(); }
});

test('unregistering a project releases its topology inventory', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('quiet');
  try {
    const entry = project.workspace.findWorkingCopy(project.workingCopyId);
    if (!entry) throw new Error('Expected a registered working copy');
    const { revision } = await project.workspace.getProjectRevision(project.workingCopyId);
    const inventory = project.workspace['reads']['topologyInventory'];
    expect(inventory.members(entry, project.contentRevision)?.has(pagePath)).toBe(true);
    await expect(project.workspace.removeProject(project.workingCopyId)).resolves.toMatchObject({ removed: true });
    expect(inventory.members(entry, project.contentRevision)).toBeUndefined();
    inventory.remember(entry, revision);
    expect(inventory.members(entry, project.contentRevision)).toBeUndefined();
  } finally { await project.close(); }
});

test('topology inventory sweeps expired scopes before evicting active copies in a burst', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('quiet');
  try {
    const entry = project.workspace.findWorkingCopy(project.workingCopyId);
    if (!entry) throw new Error('Expected a registered working copy');
    const { revision } = await project.workspace.getProjectRevision(project.workingCopyId);
    const inventory = new LiveTopologyInventory(() => true);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const copies = Array.from({ length: 80 }, (_, index) => ({ ...entry, workingCopyId: `wc-burst-${index}` }));
    inventory.remember(entry, revision);
    now += 15 * 60_000 - 1;
    for (const copy of copies.slice(0, 63)) inventory.remember(copy, revision);
    now += 2;
    for (const copy of copies.slice(63, 64)) inventory.remember(copy, revision);
    expect(inventory.members(entry)).toBeUndefined();
    expect(copies.filter(copy => inventory.members(copy))).toEqual(copies.slice(0, 64));

    for (const copy of copies.slice(64)) inventory.remember(copy, revision);
    expect(copies.filter(copy => inventory.members(copy))).toEqual(copies.slice(-64));
  } finally { await project.close(); }
});

test('an active editor continuation survives opening nine unrelated projects', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('http');
  try {
    const first = await topologyRequest(project, '/api/operations/design_get_context', { detail: 'topology', limit: 1 });
    expect(first.status).toBe(200);
    const page = await first.json();
    expect(page).toMatchObject({ ok: true, data: { contentRevision: project.contentRevision, topologyIncomplete: true } });
    expect(page.data.nextCursor).toBeUndefined();
    for (let i = 0; i < 9; i++) {
      const root = join(project.base, `unrelated-${i}`);
      await createDemoProject(root);
      const manifestPath = join(root, 'design.manifest.json');
      const manifest = manifestSchema.parse(JSON.parse(await fs.readFile(manifestPath, 'utf8')));
      await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, projectId: `project-unrelated-${i}` }));
      await project.workspace.openProject({ rootPath: root });
    }
    await fs.rename(join(project.root, pagePath), join(project.base, 'held-page.json'));
    const continuation = await editorTopology(project, project.contentRevision);
    expect(continuation.status).toBe(409);
    expect(await continuation.json()).toMatchObject({
      ok: false, error: { code: 'source_conflict', details: { retryable: true, path: pagePath } },
    });
  } finally { await project.close(); }
}, 25_000);

test('a missing stylesheet is retryable only if the dependency was in the verified source', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('http');
  const html = 'src/landing.html';
  const dependency = 'src/never-created.css';
  try {
    const original = await fs.readFile(join(project.root, html), 'utf8');
    await fs.appendFile(join(project.root, html), '<link rel="stylesheet" href="./never-created.css">');
    const response = await editorTopology(project, project.contentRevision);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      ok: false, error: { code: 'missing_reference', details: { path: html, dependency } },
    });
    await fs.writeFile(join(project.root, html), original);
    await fs.rename(join(project.root, 'src/layout.css'), join(project.base, 'held-layout.css'));
    const known = await editorTopology(project, project.contentRevision);
    expect(known.status).toBe(409);
    expect(await known.json()).toMatchObject({
      ok: false, error: { code: 'source_conflict', details: { retryable: true, path: 'src/layout.css' } },
    });
  } finally { await project.close(); }
});

test('editor preflight returns a retryable conflict for a temporarily missing previously verified descriptor', async () => {
  const project = await createProject('http');
  const page = join(project.root, pagePath);
  const holding = join(project.base, 'renamed-page.json');
  try {
    await fs.rename(page, holding);
    const conflict = await editorTopology(project, project.contentRevision);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      ok: false, error: { code: 'source_conflict', details: { retryable: true, path: pagePath } },
    });
    const withoutWitness = await editorTopology(project, `sha256:${'f'.repeat(64)}`);
    expect(withoutWitness.status).toBe(404);
    expect(await withoutWitness.json()).toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    await fs.rename(holding, page);
    expect((await editorTopology(project, project.contentRevision)).status).toBe(200);
  } finally { await project.close(); }
});

test.each(['regular', 'symlink', 'dangling symlink'] as const)('editor verifies a %s replacement after opening a live descriptor', async kind => {
  const project = await createProject('http');
  const page = join(project.root, pagePath);
  const replacement = join(project.base, 'replacement');
  const openReader = project.workspace.openSnapshot.bind(project.workspace);
  const actual = await vi.importActual<typeof fs>('node:fs/promises');
  let armed = false;
  let swapped = false;
  try {
    if (kind === 'regular') await fs.writeFile(replacement, (await fs.readFile(page, 'utf8')).replace('Overview', 'Updated'));
    else {
      const outside = join(project.base, 'outside.json');
      if (kind === 'symlink') await fs.writeFile(outside, await fs.readFile(page));
      await fs.symlink(outside, replacement);
    }
    vi.spyOn(project.workspace, 'openSnapshot').mockImplementationOnce(async (...args) => {
      const reader = await openReader(...args);
      armed = true;
      return reader;
    });
    vi.spyOn(fs, 'open').mockImplementation(async (filename, flags, mode) => {
      const handle = await actual.open(filename, flags, mode);
      if (armed && !swapped && filename === page) {
        swapped = true;
        await fs.rename(replacement, page);
      }
      return handle;
    });
    const response = await editorTopology(project, project.contentRevision);
    expect(swapped).toBe(true);
    expect(response.status).toBe(kind === 'regular' ? 409 : 403);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: kind === 'regular' ? 'source_conflict' : 'symlink_escape' } });
  } finally { vi.restoreAllMocks(); await project.close(); }
});

async function pressure(directory: string) {
  const file = await fs.open(join(directory, 'allocation.bin'), 'wx');
  try { await file.truncate(455 * 1024 * 1024); }
  finally { await file.close(); }
}

async function earlierSnapshot(project: Awaited<ReturnType<typeof createProject>>, source: string) {
  await fs.writeFile(join(project.root, sourcePath), source);
  const { contentRevision } = await project.workspace.revision(project.workingCopyId);
  await project.workspace.ensureSnapshot(project.workingCopyId, contentRevision, { automatic: true });
  return contentRevision;
}

async function maintenance(project: Awaited<ReturnType<typeof createProject>>, currentRevision: string) {
  await maintainCheckpointHistory({
    root: project.root, currentRevision, identity: await registeredDirectoryIdentity(project.root),
    verifyCurrent: async () => {
      if ((await project.workspace.revision(project.workingCopyId)).contentRevision !== currentRevision) {
        throw new DesignError('writer_busy', 'Live witness changed');
      }
    },
  });
}

async function interruptedRotation(root: string, revision: string, phase: 'detached' | 'retired') {
  const name = revision.slice(7);
  const quarantined = await withCheckpointDirectories(root, await registeredDirectoryIdentity(root), async tree => {
    const identity = await tree.identity(name);
    const detached = await tree.detach(name, identity);
    if (phase === 'detached') return detached;
    await recordCheckpointRotations(root, [{ revision }]);
    return tree.retire(detached, identity);
  });
  if (!quarantined) throw new Error('Expected a checkpoint quarantined before restart');
  return quarantined;
}

test.each(['new retirement', 'resumed retirement'] as const)('a late source switch during %s restores quarantine and clears the ledger', async phase => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('quiet');
  try {
    const revisionA = await earlierSnapshot(project, sourceA);
    const history = join(project.root, historyPrefix(revisionA));
    await pressure(history);
    await fs.writeFile(join(project.root, sourcePath), sourceB);
    const { contentRevision: revisionB } = await project.workspace.revision(project.workingCopyId);
    if (phase === 'resumed retirement') await interruptedRotation(project.root, revisionA, 'retired');
    const discard = CheckpointDirectories.prototype.discard;
    const physical = vi.fn();
    vi.spyOn(CheckpointDirectories.prototype, 'discard').mockImplementationOnce(async function (this: CheckpointDirectories, name, identity, guard) {
      expect(await readCheckpointRotations(project.root)).toContain(revisionA);
      expect(name).toMatch(/^pending-retired-/);
      await fs.writeFile(join(project.root, sourcePath), sourceA);
      return discard.call(this, name, identity, remove => guard ? guard(async () => { physical(); await remove(); }) : remove());
    });
    await expect(maintenance(project, revisionB)).rejects.toMatchObject({ code: 'writer_busy' });
    expect(physical).not.toHaveBeenCalled();
    expect(await fs.readFile(join(history, 'files', sourcePath), 'utf8')).toBe(sourceA);
    expect(await readCheckpointRotations(project.root)).not.toContain(revisionA);
    expect((await fs.readdir(join(project.root, '.system/history'))).some(name => name.startsWith('pending-'))).toBe(false);
    await expect(project.workspace.getSnapshot(project.workingCopyId, revisionA)).resolves.toMatchObject({ contentRevision: revisionA });
  } finally { await project.close(); }
});

test.each([
  ['valid', 'detached'],
  ['damaged', 'detached'],
  ['valid', 'retired'],
] as const)('a %s recreated canonical snapshot in %s recovery does not stall rotation of other history', async (kind, phase) => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('quiet');
  const { root, workspace, workingCopyId } = project;
  try {
    const a = await earlierSnapshot(project, sourceA);
    const b = await earlierSnapshot(project, sourceB);
    const canonical = join(root, historyPrefix(a));
    const history = join(root, '.system/history');
    const quarantined = await interruptedRotation(root, a, phase);
    await fs.writeFile(join(root, sourcePath), sourceA);
    await workspace.ensureSnapshot(workingCopyId, a, { transient: true });
    if (kind === 'damaged') await fs.writeFile(join(canonical, 'files', sourcePath), 'intentionally damaged bytes');
    await pressure(join(root, historyPrefix(b)));
    await maintenance(project, a);
    await maintenance(project, a);
    await expect(fs.lstat(join(root, historyPrefix(b)))).rejects.toMatchObject({ code: 'ENOENT' });
    if (kind === 'valid') {
      await expect(fs.lstat(join(history, quarantined))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(workspace.getSnapshot(workingCopyId, a)).resolves.toMatchObject({ contentRevision: a });
      expect(await readCheckpointRotations(root)).not.toContain(a);
    } else {
      expect(await fs.readFile(join(history, quarantined, 'files', sourcePath), 'utf8')).toBe(sourceA);
      expect(await fs.readFile(join(canonical, 'files', sourcePath), 'utf8')).toBe('intentionally damaged bytes');
    }
  } finally { await project.close(); }
});

test('abort during hot verification stops scheduling subsequent stat batches', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'helpra-hot-verification-'));
  const file = join(root, 'member.json');
  const controller = new AbortController();
  const reason = new DOMException('Caller cancelled', 'AbortError');
  try {
    await fs.writeFile(file, '{}');
    const stat = await fs.lstat(file, { bigint: true });
    const inventory = {
      root, dirs: [], missing: [],
      files: Array.from({ length: 96 }, () => [file, liveStatStamp(stat)] as const),
    };
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
    const lstat = vi.spyOn(fs, 'lstat').mockClear().mockImplementationOnce(async () => {
      controller.abort(reason);
      return stat;
    });
    await expect(verifyLiveSnapshot(root, inventory, undefined, controller.signal)).rejects.toBe(reason);
    expect(lstat.mock.calls.length).toBeGreaterThan(0);
    expect(lstat.mock.calls.length).toBeLessThanOrEqual(32);
    lstat.mockRestore();
    await expect(verifyLiveSnapshot(root, inventory)).resolves.toBe(true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('aborting cold getProjectRevision stops verification before its remaining stat batches', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const { root, workspace, workingCopyId, close } = await createProject('http');
  const controller = new AbortController();
  const reason = new DOMException('Caller cancelled cold verification', 'AbortError');
  const build = liveCache.buildLiveVerificationFromTrace;
  const now = Date.now;
  let building = false;
  let stats = 0;
  try {
    await Promise.all(Array.from({ length: 64 }, (_, index) => fs.writeFile(join(root, 'src', `cold-${index}.txt`), 'source')));
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 1_000);
    vi.spyOn(liveCache, 'buildLiveVerificationFromTrace').mockImplementationOnce(async (...args) => {
      building = true;
      try { return await build(...args); }
      finally { building = false; }
    });
    const { lstat } = await vi.importActual<typeof fs>('node:fs/promises');
    vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      if (building && ++stats === 1) controller.abort(reason);
      return lstat(...args);
    });
    await expect(workspace.getProjectRevision(workingCopyId, false, controller.signal)).rejects.toBe(reason);
    expect(stats).toBeGreaterThan(0);
    expect(stats).toBeLessThanOrEqual(32);
    const retry = await workspace.getProjectRevision(workingCopyId, false);
    expect(retry.revision.files).toContainEqual(expect.objectContaining({ path: 'src/cold-63.txt' }));
  } finally { vi.restoreAllMocks(); await close(); }
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test.each([true, false])('production callback retries pending A after abandonment with a queued B=%s', async queueB => {
  const schedule = CheckpointMaintenance.prototype.schedule;
  const attempts: { revision?: string; result: CheckpointAdmission }[] = [];
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(function (this: CheckpointMaintenance, root, revision, run) {
    if (!revision) return;
    schedule.call(this, root, revision, async incoming => {
      const result = await run(incoming);
      attempts.push({ revision: incoming, result });
      return result;
    });
  });
  const project = await createProject('quiet');
  const { root, workspace, workingCopyId } = project;
  const entered = gate();
  const sampleB = gate();
  const sampled = gate();
  const aQueued = gate();
  try {
    await fs.writeFile(join(root, sourcePath), sourceA);
    const revision = workspace.revision.bind(workspace);
    const { contentRevision: a } = await revision(workingCopyId);
    let reads = 0;
    vi.spyOn(workspace, 'revision').mockImplementation(async (...args) => {
      if (++reads !== 2) return revision(...args);
      entered.release();
      await sampleB.promise;
      const latest = await revision(...args);
      sampled.release();
      await aQueued.promise;
      return latest;
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    workspace.scheduleCheckpointMaintenance(workingCopyId, a, true);
    await vi.advanceTimersByTimeAsync(1);
    await entered.promise;
    await fs.writeFile(join(root, sourcePath), sourceB);
    const { contentRevision: b } = await revision(workingCopyId);
    if (queueB) workspace.scheduleCheckpointMaintenance(workingCopyId, b, true);
    sampleB.release();
    await sampled.promise;
    await fs.writeFile(join(root, sourcePath), sourceA);
    expect((await revision(workingCopyId)).contentRevision).toBe(a);
    workspace.scheduleCheckpointMaintenance(workingCopyId, a, true);
    aQueued.release();
    await vi.waitFor(() => {
      expect(attempts).toEqual([{ revision: a, result: 'abandoned' }]);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await vi.waitFor(() => expect(attempts).toEqual([{ revision: a, result: 'abandoned' }, { revision: a, result: 'saved' }]));
    await expect(workspace.getSnapshot(workingCopyId, a)).resolves.toMatchObject({ contentRevision: a });
  } finally {
    sampleB.release();
    aQueued.release();
    vi.useRealTimers();
    await project.close();
  }
}, 15_000);

test('review HTTP requests complete while recovery verifies a detached checkpoint', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('http');
  const started = gate(), resume = gate();
  let recovery: Promise<void> | undefined;
  try {
    const older = await earlierSnapshot(project, sourceA);
    const current = await earlierSnapshot(project, sourceB);
    const probe = await reviewRequests(project.service!, project.workingCopyId, project.projectId);
    await probe();
    await interruptedRotation(project.root, older, 'detached');
    const verify = CheckpointDirectories.prototype.verifyFiles;
    vi.spyOn(CheckpointDirectories.prototype, 'verifyFiles').mockImplementationOnce(async function (this: CheckpointDirectories, ...args) {
      started.release();
      await resume.promise;
      return verify.call(this, ...args);
    });
    recovery = maintenance(project, current);
    await Promise.race([started.promise, recovery.then(() => { throw new Error('Expected detached checkpoint verification'); })]);
    await expect(fs.lstat(join(project.root, '.system/local/source.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    // Release on regression so both the request and the fixture can finish.
    let expired = false;
    const releaseOnTimeout = setTimeout(() => { expired = true; resume.release(); }, 600);
    try {
      expect(Math.max(...await probe())).toBeLessThan(200);
      expect(expired).toBe(false);
    }
    finally { clearTimeout(releaseOnTimeout); }
  } finally {
    resume.release();
    try { await recovery; } finally { await project.close(); }
  }
});

test('review admission interrupts a slow final witness before the first removal', async () => {
  const project = await createProject('quiet');
  const started = gate();
  let removed = false;
  try {
    const witness = withCheckpointRemovalLock(project.root, async signal => {
      started.release();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      signal.throwIfAborted();
      removed = true;
    });
    await started.promise;
    const start = performance.now();
    const writer = withCheckpointRetentionLock(project.root, async () => {});
    await expect(witness).rejects.toMatchObject({ code: 'writer_busy' });
    await writer;
    expect(performance.now() - start).toBeLessThan(200);
    expect(removed).toBe(false);
  } finally { await project.close(); }
});

test('repeated reads of a sufficiently leased snapshot allow retirement to reach unlink', async () => {
  const project = await createProject('quiet');
  try {
    const older = await earlierSnapshot(project, sourceA);
    const current = await earlierSnapshot(project, sourceB);
    await leaseCheckpoints(project.root, [current]);
    const retired = await interruptedRotation(project.root, older, 'retired');
    let reads = 0;
    await maintainCheckpointHistory({
      root: project.root, identity: await registeredDirectoryIdentity(project.root), currentRevision: current,
      verifyCurrent: async signal => {
        if (!signal) return;
        for (let n = 0; n < 5; n++) {
          expect(await leaseCheckpoints(project.root, [current])).toBe(true);
          signal.throwIfAborted();
          reads++;
        }
      },
    });
    expect(reads).toBeGreaterThanOrEqual(5);
    await expect(fs.stat(join(project.root, '.system/history', retired))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await project.close(); }
});

test('a legacy maintenance lock without an owner does not strand rotation', async () => {
  const project = await createProject('quiet');
  try {
    const current = await earlierSnapshot(project, sourceA);
    await fs.mkdir(join(project.root, '.system/local/checkpoint-maintenance.lock'));
    const { tryAcquireFileLease } = await import('../../src/project/file-lease.js');
    const filename = join(project.root, '.system/local/checkpoint-maintenance.lease');
    const create = await tryAcquireFileLease(filename);
    if (!create) throw new Error('Fixture lease is busy');
    create();
    const child = spawn(process.execPath, ['--input-type=module', '--eval', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.send('locked');
      process.on('message', () => {});
    `, filename], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(child, 'exit');
    try {
      await Promise.race([once(child, 'message'), exited.then(() => { throw new Error('Fixture lease owner exited'); })]);
      await expect(maintenance(project, current)).rejects.toMatchObject({ code: 'writer_busy' });
    } finally { child.kill('SIGKILL'); await exited; }
    await maintenance(project, current);
  } finally { await project.close(); }
});

test('replies to other threads allow checkpoint rotation to reach the first unlink', async () => {
  vi.spyOn(CheckpointMaintenance.prototype, 'schedule').mockImplementation(() => undefined);
  const project = await createProject('http');
  try {
    const older = await earlierSnapshot(project, sourceA);
    const current = await earlierSnapshot(project, sourceB);
    const probe = await reviewRequests(project.service!, project.workingCopyId, project.projectId);
    await probe();
    await probe();
    await pressure(join(project.root, historyPrefix(older)));
    const directory = join(project.root, '.system/review/threads');
    const threads = await Promise.all((await fs.readdir(directory)).filter(name => name.endsWith('.json')).map(async name =>
      JSON.parse(await fs.readFile(join(directory, name), 'utf8')) as { id: string; threadVersion: number }));
    const reply = async (thread: typeof threads[number]) => {
      const result = await project.service!.operations.execute('design_reply_comment', {
        workingCopyId: project.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Another observation.',
      }, { kind: 'human', trustedLocal: true });
      if (!result.ok) throw new Error(result.error.code);
      thread.threadVersion = result.data.threadVersion;
    };
    const retention = await import('../../src/project/snapshot-retention.js');
    const queue = retention.withCheckpointRetentionLock;
    let admitted: (() => void) | undefined;
    vi.spyOn(retention, 'withCheckpointRetentionLock').mockImplementation((...args) => {
      const pending = queue(...args);
      admitted?.();
      return pending;
    });
    const replies: Promise<void>[] = [];
    let final = false;
    try {
      await maintainCheckpointHistory({
        root: project.root, currentRevision: current, identity: await registeredDirectoryIdentity(project.root),
        verifyCurrent: async signal => {
          if (!signal) {
            for (const thread of threads) await reply(thread);
            return;
          }
          final = true;
          const started = gate();
          admitted = started.release;
          const submitting = reply(threads[0]!);
          replies.push(submitting);
          await Promise.race([started.promise, submitting]);
          signal.throwIfAborted();
        },
      });
    } finally { await Promise.all(replies); }
    expect(final).toBe(true);
    expect(threads.length).toBeGreaterThanOrEqual(2);
    await expect(fs.stat(join(project.root, historyPrefix(older)))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await project.close(); }
});

test('a newly published reference to the candidate still prevents retirement under the fence', async () => {
  const project = await createProject('quiet');
  try {
    const older = await earlierSnapshot(project, sourceA);
    const current = await earlierSnapshot(project, sourceB);
    const history = join(project.root, historyPrefix(older));
    await pressure(history);
    const { ReviewStore } = await import('../../src/review/storage.js');
    const store = new ReviewStore(project.workspace);
    let published = false;
    await expect(maintainCheckpointHistory({
      root: project.root, identity: await registeredDirectoryIdentity(project.root), currentRevision: current,
      lockSourceForBatch: async action => {
        if (!published) {
          published = true;
          await store.write(project.workingCopyId, 'threads', 'new-reference.json',
            JSON.stringify({ status: 'open', observed: { contentRevision: older } }), [older]);
        }
        return action();
      },
      verifyCurrent: async () => {},
    })).rejects.toMatchObject({ code: 'writer_busy' });
    expect(published).toBe(true);
    expect((await fs.stat(history)).isDirectory()).toBe(true);
  } finally { await project.close(); }
});
