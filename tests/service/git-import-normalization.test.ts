import { randomBytes } from 'node:crypto';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { externalIntegrationApi, gitAutoSyncViewSchema, gitBindingViewSchema } from '../../src/contracts/external-integrations.js';
import { designLockSchema, manifestSchema } from '../../src/contracts/project.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { hashBytes, jsonText } from '../../src/project/paths.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { validatePublication } from '../../src/publication/validate.js';
import { GitAutoSyncScheduler } from '../../src/service/external/git/auto-sync.js';
import { matchVersion, result, errorCode } from '../fixtures/external-account.js';
import { normalizedGitImportFixture } from '../fixtures/git-import-normalization.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';

type Fixture = Awaited<ReturnType<typeof normalizedGitImportFixture>>;

async function withImport(run: (fixture: Fixture, scheduler: GitAutoSyncScheduler) => Promise<void>,
  settings?: Parameters<typeof normalizedGitImportFixture>[1]) {
  const start = vi.spyOn(GitAutoSyncScheduler.prototype, 'start').mockReturnValue(undefined);
  try {
    const fixture = await normalizedGitImportFixture(undefined, settings);
    try {
      const scheduler = start.mock.contexts.find(context => context instanceof GitAutoSyncScheduler);
      if (!scheduler) throw new Error('Project scheduler did not start');
      await run(fixture, scheduler);
    } finally { await fixture.close(); }
  } finally { start.mockRestore(); }
}

const autoEndpoint = ({ projectKey }: Fixture) => '/api/external/projects/' + projectKey + '/git-auto-sync';
async function binding({ fx, projectKey }: Fixture) {
  const destination = await fx.store.gitSync({ action: 'readDestination', projectKey });
  if (!destination) throw new Error('Imported binding is missing');
  return destination.binding;
}

async function refresh(fixture: Fixture) {
  const { version } = await binding(fixture);
  return result(await fixture.fx.raw(autoEndpoint(fixture), fixture.headers, 'POST', { expectedVersion: version }), gitAutoSyncViewSchema);
}

async function pull({ fx, projectKey, headers, workingCopyId }: Fixture, version: number) {
  const { contentRevision } = await fx.editor.workspace.revision(workingCopyId);
  return fx.raw(externalIntegrationApi.binding(projectKey) + '/pull', { ...headers, ...matchVersion(version) },
    'POST', { expectedRevision: contentRevision });
}

async function useLegacyBaseline(fixture: Fixture, saved: Awaited<ReturnType<typeof binding>>) {
  const database = new DatabaseSync(path.join(fixture.fx.stateDir, externalStateFiles.database));
  try {
    const pairs = saved.importBaseline.filter(entry => entry.localHash !== entry.remoteHash)
      .map(({ path, remoteHash, localHash }) => ({ path, remoteHash, localHash }));
    database.prepare('UPDATE git_bindings SET import_baseline = ?, synced_owned_digest = NULL WHERE project_key = ?')
      .run(JSON.stringify(pairs), fixture.projectKey);
    return pairs;
  } finally { database.close(); }
}

it.each([
  ['manual refresh', false], ['background', false], ['pull', false],
  ['manual refresh', true], ['background', true], ['pull', true],
] as const)('updates the normalized import through %s (previous conflict: %s)', async (mode, existingConflict) => {
  await withImport(async (fixture, scheduler) => {
    const { fx, projectKey, projectName, workingCopyId, headers } = fixture;
    const before = await binding(fixture);
    expect(before.importBaseline).toHaveLength(2);
    expect(before.importBaseline.every(entry => entry.localHash !== entry.remoteHash)).toBe(true);
    const database = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database));
    try {
      const live = await fx.editor.workspace.revision(workingCopyId);
      const remoteRevision = hashBytes(JSON.stringify(live.files.map(({ path, hash }) => ({
        path, hash: before.importBaseline.find(entry => entry.path === path)?.remoteHash ?? hash,
      }))));
      if (existingConflict) database.prepare(`UPDATE git_bindings SET sync_status = 'conflict', synced_revision = ?,
        last_error_code = 'git_non_fast_forward_conflict', error_streak = 3, next_retry_at = 0
        WHERE project_key = ?`).run(remoteRevision, projectKey);
      expect(database.prepare('SELECT last_synced_at FROM git_bindings WHERE project_key = ?').get(projectKey))
        .toMatchObject({ last_synced_at: null });
      const oid = await fixture.advance('Incoming metadata');
      if (mode === 'background') await scheduler.check();
      else if (mode === 'manual refresh') {
        expect(result(await fx.raw(autoEndpoint(fixture), headers, 'POST', { expectedVersion: before.version }), gitAutoSyncViewSchema))
          .toMatchObject({ status: 'synced', lastErrorCode: null });
      } else {
        const pull = await fx.raw(externalIntegrationApi.binding(projectKey) + '/pull', { ...headers, ...matchVersion(before.version) },
          'POST', { expectedRevision: live.contentRevision });
        expect(pull.status, pull.body).toBe(200);
      }
      expect(result(await fx.raw(autoEndpoint(fixture), headers), gitAutoSyncViewSchema))
        .toMatchObject({ status: 'synced', lastErrorCode: null, lastSyncedAt: expect.any(Number) });
      const after = await binding(fixture);
      expect(after).toMatchObject({ lastCommitOid: oid, syncedRevision: (await fx.editor.workspace.revision(workingCopyId)).contentRevision });
      expect(after.syncedRevision).not.toBe(before.syncedRevision);
      const manifest = await fixture.read('design.manifest.json');
      const lock = await fixture.read('design.lock.json');
      expect(JSON.parse(manifest.content)).toMatchObject({ name: projectName, description: 'Incoming metadata' });
      expect(JSON.parse(manifest.content)).not.toHaveProperty('designSystemRef');
      expect(JSON.parse(lock.content)).toMatchObject({ dependencies: { example: 'Incoming metadata' } });
      expect(JSON.parse(lock.content)).not.toHaveProperty('designSystem');
      expect(after.importBaseline).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: 'design.manifest.json', remoteHash: hashBytes(await fixture.remote('design.json')), localHash: manifest.hash }),
        expect.objectContaining({ path: 'design.lock.json', remoteHash: hashBytes(await fixture.remote('design.lock.json')), localHash: lock.hash }),
      ]));
      const next = await fixture.advance('Another upstream edit');
      if (mode === 'background') await scheduler.check();
      else await fx.raw(autoEndpoint(fixture), headers, 'POST', { expectedVersion: before.version });
      expect((await binding(fixture)).lastCommitOid).toBe(next);
    } finally { database.close(); }
  });
}, 45_000);

it.each([false, true])('keeps the import choices after upstream matches them (full match: %s)', async full => {
  await withImport(async (fixture, scheduler) => {
    const { projectName, advanceFile, remote, read } = fixture;
    const before = await binding(fixture);
    const remoteManifest = manifestSchema.parse(JSON.parse(await remote('design.json')));
    const localManifest = await read('design.manifest.json');
    const localLock = await read('design.lock.json');
    await advanceFile('design.json', full ? localManifest.content : JSON.stringify({ ...remoteManifest, name: projectName }));
    const converged = full ? await advanceFile('design.lock.json', localLock.content) : undefined;
    await scheduler.check();
    const after = await binding(fixture);
    expect(after.lastCommitOid).not.toBe(before.lastCommitOid);
    expect(after.importBaseline.find(entry => entry.path === 'design.manifest.json')?.fields).toContain('name');
    if (full) {
      expect(after.lastCommitOid).toBe(converged);
      expect(after.importBaseline).toHaveLength(2);
      expect(after.importBaseline.every(entry => entry.localHash === entry.remoteHash)).toBe(true);
    }
    const next = await fixture.advance('Upstream diverged again');
    expect(await refresh(fixture)).toMatchObject({ status: 'synced', lastErrorCode: null });
    expect((await binding(fixture)).lastCommitOid).toBe(next);
    expect(JSON.parse((await read('design.manifest.json')).content)).toMatchObject({ name: projectName, description: 'Upstream diverged again' });
    expect(JSON.parse((await read('design.manifest.json')).content)).not.toHaveProperty('designSystemRef');
    expect(JSON.parse((await read('design.lock.json')).content)).not.toHaveProperty('designSystem');
  });
}, 45_000);

it.each([false, true])('trusts an acknowledged rename at the same Git OID (legacy stale pair: %s)', async legacy => {
  await withImport(async (fixture, scheduler) => {
    const { fx, base, workingCopyId, headers } = fixture;
    const before = await binding(fixture);
    const renamed = await fx.success('design_update_project', {
      workingCopyId, operationId: 'return-to-original-name', expectedRevision: before.syncedRevision, name: 'Original Git name',
    }, headers);
    await expect.poll(async () => (await binding(fixture)).syncedRevision).toBe(renamed.contentRevision);
    const after = await binding(fixture);
    expect(after.lastCommitOid).toBe(base);
    const { hash } = await fixture.read('design.manifest.json');
    expect(after.importBaseline).toContainEqual(expect.objectContaining({
      path: 'design.manifest.json', localHash: hash, remoteHash: hash, fields: expect.arrayContaining(['name']),
    }));
    if (legacy) {
      await useLegacyBaseline(fixture, before);
      const previous = before.importBaseline.find(entry => entry.path === 'design.manifest.json');
      if (!previous) throw new Error('Missing original manifest normalization');
      expect(await fx.store.gitSync({ action: 'readImportReceiptHistory', projectKey: fixture.projectKey, workingCopyId,
        version: before.version, path: previous.path, beforeHash: previous.localHash, oid: base,
        revision: renamed.contentRevision, localHash: hash })).toMatchObject({
        origin: { baseOid: base, oid: base, beforeRevision: before.syncedRevision }, successors: [],
      });
      expect(previous.remoteHash).toBe(hash);
    }
    const oid = await fixture.advanceFile('src/upstream.css', '/* Incoming stylesheet */');
    await scheduler.check();
    expect(result(await fx.raw(autoEndpoint(fixture), headers), gitAutoSyncViewSchema))
      .toMatchObject({ status: 'synced', lastErrorCode: null });
    expect((await binding(fixture)).lastCommitOid).toBe(oid);
    const upstream = manifestSchema.parse(JSON.parse(await fixture.remote('design.json')));
    await fixture.advanceFile('design.json', jsonText({ ...upstream, name: 'The upstream name changes after the rename' }));
    expect(await refresh(fixture)).toMatchObject({ status: 'synced' });
    expect(JSON.parse((await fixture.read('design.manifest.json')).content)).toMatchObject({ name: 'Original Git name' });
    expect((await pull(fixture, before.version)).status).toBe(200);
  }, { linked: false });
}, 60_000);

it('uses one metered snapshot for a 22 MiB replacement, even with legacy normalization', async () => {
  const size = 22 * 1024 * 1024;
  await withImport(async (fixture, scheduler) => {
    const { provider, base, advanceFile } = fixture;
    await useLegacyBaseline(fixture, await binding(fixture));
    const file = 'assets/sync-payload.bin';
    const fresh = randomBytes(size);
    await advanceFile(file, fresh);
    const oid = await fixture.advance('Incoming large Git snapshot');
    const before = provider.uploadPackBytes;
    await scheduler.check();
    expect(provider.uploadPackBytes - before).toBeGreaterThanOrEqual(size);
    expect(provider.uploadPackBytes - before).toBeLessThan(size + 1024 * 1024);
    expect(provider.metadataReads).toEqual(expect.arrayContaining([
      { ref: base, file: 'designs/project/design.json' }, { ref: base, file: 'designs/project/design.lock.json' },
    ]));
    expect(provider.metadataReads.every(read => /^designs\/project\/design(?:\.manifest|\.lock)?\.json$/u.test(read.file))).toBe(true);
    expect((await binding(fixture)).lastCommitOid).toBe(oid);
    const revision = await fixture.fx.editor.workspace.revision(fixture.workingCopyId);
    expect(revision.files).toContainEqual({ path: file, hash: hashBytes(fresh), size });
    const next = await advanceFile(file, randomBytes(size));
    const beforeManual = provider.uploadPackBytes;
    expect(await refresh(fixture)).toMatchObject({ status: 'synced', lastErrorCode: null });
    expect(provider.uploadPackBytes - beforeManual).toBeGreaterThanOrEqual(size);
    expect(provider.uploadPackBytes - beforeManual).toBeLessThan(size + 1024 * 1024);
    expect((await binding(fixture)).lastCommitOid).toBe(next);
  }, { payload: randomBytes(size) });
}, 90_000);

it('refuses Pull at the same Git head after a local source file was deleted', async () => {
  await withImport(async fixture => {
    const file = 'src/unreferenced-sync.css';
    const oid = await fixture.advanceFile(file, '/* Unreferenced Git file */');
    expect(await refresh(fixture)).toMatchObject({ status: 'synced' });
    const before = await binding(fixture);
    expect(before.lastCommitOid).toBe(oid);
    const copy = (await fixture.fx.editor.workspace.listWorkingCopies()).find(entry => entry.workingCopyId === fixture.workingCopyId);
    if (!copy) throw new Error('Imported working copy is missing');
    const target = path.join(copy.rootPath, file);
    await rm(target);
    const response = await pull(fixture, before.version);
    expect(response.status).toBe(409);
    expect(errorCode(response)).toBe('git_baseline_conflict');
    await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await binding(fixture)).toEqual(before);
  });
}, 45_000);

const syncModes = ['background', 'refresh', 'pull'] as const;

async function synchronizedBy(fixture: Fixture, scheduler: GitAutoSyncScheduler, mode: typeof syncModes[number], oid: string) {
  if (mode === 'background') await scheduler.check();
  if (mode === 'refresh') expect(await refresh(fixture)).toMatchObject({ status: 'synced', lastErrorCode: null });
  if (mode === 'pull') expect((await pull(fixture, (await binding(fixture)).version)).status).toBe(200);
  expect(result(await fixture.fx.raw(autoEndpoint(fixture), fixture.headers), gitAutoSyncViewSchema))
    .toMatchObject({ status: 'synced', lastErrorCode: null });
  expect(await binding(fixture)).toMatchObject({ lastCommitOid: oid, syncedOwnedDigest: expect.stringMatching(/^sha256:/u) });
}

async function refusedByAll(fixture: Fixture, scheduler: GitAutoSyncScheduler, oid: string) {
  await scheduler.check();
  expect(result(await fixture.fx.raw(autoEndpoint(fixture), fixture.headers), gitAutoSyncViewSchema))
    .toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
  expect(await refresh(fixture)).toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
  const response = await pull(fixture, (await binding(fixture)).version);
  expect(response.status).toBe(409);
  expect(errorCode(response)).toBe('git_non_fast_forward_conflict');
  expect((await binding(fixture)).lastCommitOid).toBe(oid);
}

async function upgradeV29(fixture: Fixture, editOldState?: (db: DatabaseSync) => void) {
  const starts = vi.mocked(GitAutoSyncScheduler.prototype.start).mock.contexts;
  const previousStarts = starts.length;
  await fixture.fx.stop();
  const database = new DatabaseSync(path.join(fixture.fx.stateDir, externalStateFiles.database));
  try {
    editOldState?.(database);
    database.exec(`
      ALTER TABLE source_intents DROP COLUMN incoming_baseline;
      ALTER TABLE source_intents DROP COLUMN selects_design_system;
      ALTER TABLE git_bindings DROP COLUMN synced_owned_digest;
      DROP TABLE preview_asset_leases;
      DROP TABLE preview_lease_clock;
      DROP INDEX preview_grants_deadline;
      DROP INDEX preview_grants_retired;
      ALTER TABLE resource_grants DROP COLUMN preview_deadline;
      ALTER TABLE resource_grants DROP COLUMN preview_retired_at;
      DELETE FROM schema_migrations WHERE version > 29;
      PRAGMA user_version = 29;
    `);
  } finally { database.close(); }
  await fixture.fx.restart();
  await expect.poll(() => starts.length).toBeGreaterThan(previousStarts);
  const scheduler = starts.at(-1);
  if (!(scheduler instanceof GitAutoSyncScheduler)) throw new Error('Project scheduler did not restart');
  return scheduler;
}

it('keeps the equal-at-import name from a legacy manifest pair for a shared system', async () => {
  await withImport(async (fixture, scheduler) => {
    expect(await useLegacyBaseline(fixture, await binding(fixture))).toEqual([
      expect.objectContaining({ path: 'design.manifest.json' }),
    ]);
    const manifest = manifestSchema.parse(JSON.parse(await fixture.remote('design.json')));
    expect(manifest.name).toBe(fixture.projectName);
    const oid = await fixture.advanceFile('design.json', jsonText({ ...manifest, name: 'Renamed only in Git' }));
    await synchronizedBy(fixture, scheduler, 'background', oid);
    expect(JSON.parse((await fixture.read('design.manifest.json')).content)).toMatchObject({ name: fixture.projectName,
      designSystemRef: { systemId: fixture.system?.systemId } });
  }, { linked: false, selection: 'shared', projectName: 'Original Git name' });
}, 45_000);

it.each(syncModes)('keeps an acknowledged Studio system choice through %s with only an imported name pair', async mode => {
  await withImport(async (fixture, scheduler) => {
    const { fx, headers, workingCopyId } = fixture;
    const before = await binding(fixture);
    if (mode !== 'refresh') expect(await useLegacyBaseline(fixture, before)).toHaveLength(1);
    const system = await fx.success('design_create_design_system', { name: 'Linked in Studio' }, headers);
    const { contentRevision } = await fx.success('design_set_project_design_system', {
      workingCopyId, expectedRevision: before.syncedRevision, designSystemId: system.systemId,
    }, headers);
    await expect.poll(async () => (await binding(fixture)).syncedRevision, { timeout: 15_000 }).toBe(contentRevision);
    const acknowledged = await binding(fixture);
    expect(acknowledged.lastCommitOid).not.toBe(before.lastCommitOid);
    expect(acknowledged.importBaseline).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'design.manifest.json', fields: expect.arrayContaining(['name', 'designSystemRef']) }),
      expect.objectContaining({ path: 'design.lock.json', fields: ['designSystem'] }),
    ]));
    const oid = await fixture.advance('Independent upstream metadata');
    await synchronizedBy(fixture, scheduler, mode, oid);
    expect(JSON.parse((await fixture.read('design.manifest.json')).content)).toMatchObject({
      name: fixture.projectName, description: 'Independent upstream metadata', designSystemRef: { systemId: system.systemId },
    });
    expect(JSON.parse((await fixture.read('design.lock.json')).content)).not.toHaveProperty('designSystem');
  }, { linked: false, selection: 'omitted' });
}, 60_000);

async function settleV29(fixture: Fixture, oid: string, change?: { path: string; expectedHash: string | null; content: string }) {
  const { fx, workingCopyId, projectKey } = fixture;
  const { contentRevision } = await fx.editor.workspace.revision(workingCopyId);
  const { version } = await binding(fixture);
  await fx.editor.git.sources.apply({
    projectKey, workingCopyId, actorId: null, actorName: 'Git', actorKind: 'agent', channel: 'http', action: 'git_import',
    input: { oid, version }, expectedRevision: contentRevision, incomingOid: oid,
  }, operationId => change ? fx.editor.workspace.applyFiles({ workingCopyId, expectedRevision: contentRevision, operationId,
    changeScope: { kind: 'project' }, changes: [change] }) : Promise.resolve({ contentRevision }));
}

async function settleV29Description(fixture: Fixture, description: string) {
  const remote = manifestSchema.parse(JSON.parse(await fixture.remote('design.json')));
  const content = jsonText({ ...remote, description });
  const oid = await fixture.advanceFile('design.json', content);
  const { hash: expectedHash } = await fixture.read('design.manifest.json');
  await settleV29(fixture, oid, { path: 'design.manifest.json', expectedHash, content });
  return oid;
}

async function saveStudioCss(fixture: Fixture) {
  const applied = await fixture.fx.success('design_apply_changes', {
    workingCopyId: fixture.workingCopyId, operationId: 'studio-css',
    expectedRevision: (await fixture.fx.editor.workspace.revision(fixture.workingCopyId)).contentRevision,
    changeScope: { kind: 'project' },
    changes: [{ path: 'src/studio-edit.css', content: '/* Studio stylesheet */', expectedHash: null }],
  }, fixture.headers);
  return applied;
}

async function postUpgradeCss(fixture: Fixture) {
  const applied = await saveStudioCss(fixture);
  await expect.poll(async () => (await binding(fixture)).syncedRevision, { timeout: 15_000 }).toBe(applied.contentRevision);
}

async function workingCopyRoot({ fx, workingCopyId }: Fixture) {
  const copy = (await fx.editor.workspace.listWorkingCopies()).find(copy => copy.workingCopyId === workingCopyId);
  if (!copy) throw new Error('Missing imported working copy');
  return copy.rootPath;
}

it.each([...syncModes, 'same-head outbound', 'missing no-op', 'local metadata edit', 'unacknowledged outbound preimage'] as const)(
  'recovers v29 byte-identical upstream convergence through %s', async mode => {
  await withImport(async fixture => {
    const { fx, workingCopyId, projectKey, headers } = fixture;
    const imported = await binding(fixture);
    const snapshot = await fixture.read('design.manifest.json');
    expect(await useLegacyBaseline(fixture, imported)).toEqual([
      expect.objectContaining({ path: 'design.manifest.json', localHash: snapshot.hash }),
    ]);
    const converged = await fixture.advanceFile('design.json', snapshot.content);
    await settleV29(fixture, converged);
    expect(await binding(fixture)).toMatchObject({ lastCommitOid: converged, syncedRevision: imported.syncedRevision });
    if (!imported.syncedRevision) throw new Error('Missing synced revision at import');
    if (mode !== 'unacknowledged outbound preimage') {
      const history = path.join(await workingCopyRoot(fixture), historyPrefix(imported.syncedRevision));
      await rename(history, history + '.relocated').catch(error => {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      });
      await expect(fx.editor.workspace.openCanonicalSnapshot(workingCopyId, imported.syncedRevision, { requireSaved: true }))
        .rejects.toMatchObject({ code: 'snapshot_unavailable' });
    }
    const scheduler = await upgradeV29(fixture, db => {
      expect(db.prepare(`SELECT state, manifest_of_paths AS files, base_revision AS before, result_revision AS after
        FROM source_intents WHERE project_key = ? AND incoming_oid = ?`).get(projectKey, converged))
        .toMatchObject({ state: 'applied', files: '[]', before: imported.syncedRevision, after: imported.syncedRevision });
      if (mode === 'missing no-op') db.prepare('DELETE FROM source_intents WHERE incoming_oid = ?').run(converged);
    });
    if (mode === 'same-head outbound') {
      await postUpgradeCss(fixture);
      expect((await binding(fixture)).lastCommitOid).not.toBe(converged);
      expect(await fixture.remote('src/studio-edit.css')).toBe('/* Studio stylesheet */');
    } else if (mode === 'unacknowledged outbound preimage') {
      const content = '/* Source edit outside the acknowledged Git history */';
      await writeFile(path.join(await workingCopyRoot(fixture), 'src/local-before-studio.css'), content);
      await saveStudioCss(fixture);
      await expect.poll(async () => result(await fx.raw(externalIntegrationApi.binding(projectKey), headers), gitBindingViewSchema).binding?.errorCode,
        { timeout: 15_000 }).toBe('git_non_fast_forward_conflict');
      expect(await binding(fixture)).toMatchObject({ lastCommitOid: converged, syncedRevision: imported.syncedRevision });
      expect((await fixture.read('src/local-before-studio.css')).content).toBe(content);
      return;
    } else {
      if (mode === 'local metadata edit') {
        const manifest = manifestSchema.parse(JSON.parse(snapshot.content));
        const content = jsonText({ ...manifest, name: 'Unacknowledged Studio name' });
        await writeFile(path.join(await workingCopyRoot(fixture), snapshot.path), content);
      }
      const previous = await fixture.read(snapshot.path);
      const oid = await fixture.advanceFile('src/after-convergence.css', '/* Independent Git edit */');
      if (mode === 'missing no-op' || mode === 'local metadata edit') {
        await refusedByAll(fixture, scheduler, converged);
        expect(await fixture.read(snapshot.path)).toEqual(previous);
        return;
      }
      await synchronizedBy(fixture, scheduler, mode, oid);
    }
    expect(await fixture.read(snapshot.path)).toEqual(snapshot);
    expect((await binding(fixture)).importBaseline).toContainEqual(expect.objectContaining({
      path: snapshot.path, localHash: snapshot.hash, remoteHash: snapshot.hash, fields: expect.arrayContaining(['name']),
    }));
  }, { linked: false, selection: 'omitted' });
}, 75_000);

it.each([...syncModes, 'missing gap snapshot', 'changed project file', 'changed project metadata'] as const)(
  'recovers a v29 receipt chain with a shared catalog revision gap through %s', async mode => {
  await withImport(async fixture => {
    const { fx, workingCopyId, headers } = fixture;
    const imported = await binding(fixture);
    const system = await fx.success('design_create_design_system', { name: 'Catalog selected on v29' }, headers);
    const { contentRevision } = await fx.success('design_set_project_design_system', {
      workingCopyId, expectedRevision: imported.syncedRevision, designSystemId: system.systemId,
    }, headers);
    await expect.poll(async () => (await binding(fixture)).syncedRevision, { timeout: 15_000 }).toBe(contentRevision);
    const before = await fx.editor.workspace.revision(workingCopyId);
    await updateSharedCatalog(fixture, system);
    const catalogEdit = await fx.editor.workspace.revision(workingCopyId);
    const owned = (files: typeof before.files) => files.filter(file => !file.path.startsWith('design-system/'));
    expect(catalogEdit.contentRevision).not.toBe(before.contentRevision);
    expect(owned(catalogEdit.files)).toEqual(owned(before.files));

    if (mode === 'changed project file' || mode === 'changed project metadata') {
      const root = await workingCopyRoot(fixture);
      if (mode === 'changed project file') await writeFile(path.join(root, 'src/coverage-samples.md'), 'Unsynced project-owned file');
      else {
        const lock = designLockSchema.parse(JSON.parse((await fixture.read('design.lock.json')).content));
        await writeFile(path.join(root, 'design.lock.json'), jsonText({ ...lock, dependencies: { local: 'Unacknowledged' } }));
      }
    }
    const gap = await fx.editor.workspace.revision(workingCopyId);
    const css = { path: 'src/accepted-on-v29.css', content: '/* Git edit after the shared catalog changed */', expectedHash: null };
    const settled = await fixture.advanceFile(css.path, css.content);
    await settleV29(fixture, settled, css);
    expect(await binding(fixture)).toMatchObject({ lastCommitOid: settled });
    await expect(fx.editor.workspace.openCanonicalSnapshot(workingCopyId, gap.contentRevision, { requireSaved: true })).resolves.toBeDefined();
    expect(await useLegacyBaseline(fixture, imported)).toHaveLength(1);
    const scheduler = await upgradeV29(fixture);

    if (mode === 'missing gap snapshot') {
      const snapshot = path.join(await workingCopyRoot(fixture), historyPrefix(gap.contentRevision));
      await rename(snapshot, snapshot + '.relocated');
    }
    const description = 'Next Git edit after the shared catalog gap';
    const oid = await fixture.advance(description);
    if (mode === 'missing gap snapshot' || mode === 'changed project file' || mode === 'changed project metadata') {
      const previous = await fx.editor.workspace.revision(workingCopyId);
      await refusedByAll(fixture, scheduler, settled);
      expect((await fx.editor.workspace.revision(workingCopyId)).contentRevision).toBe(previous.contentRevision);
    } else {
      await synchronizedBy(fixture, scheduler, mode, oid);
      expect(await fx.editor.workspace.readManifest(workingCopyId)).toMatchObject({
        name: fixture.projectName, description, designSystemRef: { systemId: system.systemId },
      });
      expect(designLockSchema.parse(JSON.parse((await fixture.read('design.lock.json')).content))).not.toHaveProperty('designSystem');
    }
  }, { linked: false, selection: 'omitted' });
}, 75_000);

it.each([...syncModes, 'unacknowledged local edit', 'missing snapshot'] as const)('recovers the v29 published system selection through %s', async mode => {
  await withImport(async fixture => {
    const { fx, workingCopyId, headers } = fixture;
    const imported = await binding(fixture);
    const system = await fx.success('design_create_design_system', { name: 'Selected before upgrade' }, headers);
    const { contentRevision } = await fx.success('design_set_project_design_system', {
      workingCopyId, expectedRevision: imported.syncedRevision, designSystemId: system.systemId,
    }, headers);
    await expect.poll(async () => (await binding(fixture)).syncedRevision, { timeout: 15_000 }).toBe(contentRevision);
    expect((await binding(fixture)).lastCommitOid).not.toBe(imported.lastCommitOid);
    const description = 'Latest upstream description accepted before upgrade';
    const lastCommitOid = await settleV29Description(fixture, description);
    const pairs = await useLegacyBaseline(fixture, imported);
    expect(pairs).toEqual([expect.objectContaining({ path: 'design.manifest.json' })]);
    const scheduler = await upgradeV29(fixture);
    const settled = await binding(fixture);
    expect(settled).toMatchObject({ lastCommitOid, importBaseline: pairs, syncedOwnedDigest: null });
    const oid = await fixture.advanceFile('src/next-remote.css', '/* Independent post-upgrade change */');
    if (mode === 'unacknowledged local edit') {
      const original = await fixture.read('design.manifest.json');
      const content = jsonText({ ...manifestSchema.parse(JSON.parse(original.content)), description: 'Unsynced Studio edit' });
      await fx.editor.workspace.applyFiles({ workingCopyId,
        expectedRevision: (await fx.editor.workspace.revision(workingCopyId)).contentRevision, operationId: 'unacknowledged-local-edit',
        changeScope: { kind: 'project' }, changes: [{ path: 'design.manifest.json', expectedHash: original.hash, content }] });
      await refusedByAll(fixture, scheduler, lastCommitOid);
      expect((await fixture.read('design.manifest.json')).content).toBe(content);
      return;
    }
    if (mode === 'missing snapshot') {
      const copy = (await fx.editor.workspace.listWorkingCopies()).find(copy => copy.workingCopyId === workingCopyId);
      if (!copy) throw new Error('Missing imported working copy');
      const snapshot = path.join(copy.rootPath, historyPrefix(contentRevision));
      await rename(snapshot, snapshot + '.relocated');
      const previous = await fixture.read('design.manifest.json');
      await refusedByAll(fixture, scheduler, lastCommitOid);
      expect(await fixture.read('design.manifest.json')).toEqual(previous);
      return;
    }
    await synchronizedBy(fixture, scheduler, mode, oid);
    expect(await fx.editor.workspace.readManifest(workingCopyId)).toMatchObject({
      name: fixture.projectName, description, designSystemRef: { systemId: system.systemId },
    });
    expect(JSON.parse((await fixture.read('design.lock.json')).content)).not.toHaveProperty('designSystem');
    expect((await binding(fixture)).importBaseline).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'design.manifest.json', fields: ['name', 'designSystemRef'] }),
      expect.objectContaining({ path: 'design.lock.json', fields: ['designSystem'] }),
    ]));
  }, { linked: false, selection: 'omitted' });
}, 60_000);

it.each([...syncModes, 'outbound successor', 'post-upgrade CSS', 'missing receipt', 'unacknowledged receipt', 'corrupt receipt'] as const)(
  'recovers v29 incoming metadata followed by later receipts through %s', async mode => {
  await withImport(async fixture => {
    const { fx, workingCopyId, projectKey } = fixture;
    const before = await binding(fixture);
    const pairs = await useLegacyBaseline(fixture, before);
    expect(pairs).toHaveLength(1);
    const legacyOid = await settleV29Description(fixture, 'First change accepted on v29');
    const intermediate = await settleV29Description(fixture, 'Second change accepted on v29');
    const description = 'Latest change accepted on v29';
    await settleV29Description(fixture, description);
    const overwritten = await fixture.read('design.manifest.json');
    const css = { path: 'src/already-acknowledged.css', content: '/* Already accepted before upgrade */', expectedHash: null };
    const cssOid = await fixture.advanceFile(css.path, css.content);
    await settleV29(fixture, cssOid, css);
    if (mode === 'outbound successor') {
      await postUpgradeCss(fixture);
      await useLegacyBaseline(fixture, before);
    }
    const settled = await binding(fixture);
    if (!settled.lastCommitOid) throw new Error('Missing acknowledged commit');
    expect(settled.lastCommitOid).not.toBe(legacyOid);
    expect(settled.importBaseline).toEqual(pairs);
    expect(settled.syncedRevision).toBe((await fx.editor.workspace.revision(workingCopyId)).contentRevision);
    expect(await fixture.read('design.manifest.json')).toEqual(overwritten);
    const scheduler = await upgradeV29(fixture, database => {
      expect(database.prepare('SELECT count(*) AS count FROM git_jobs WHERE project_key = ?').get(projectKey)?.count)
        .toBe(mode === 'outbound successor' ? 1 : 0);
      if (mode === 'missing receipt') database.prepare('DELETE FROM source_intents WHERE incoming_oid = ?').run(legacyOid);
      if (mode === 'unacknowledged receipt') database.prepare("UPDATE source_intents SET state = 'aborted' WHERE incoming_oid = ?").run(intermediate);
      if (mode === 'corrupt receipt') database.prepare("UPDATE source_intents SET manifest_of_paths = '[]' WHERE incoming_oid = ?").run(intermediate);
    });
    if (mode === 'post-upgrade CSS') {
      await postUpgradeCss(fixture);
      expect((await binding(fixture)).importBaseline).toContainEqual(expect.objectContaining({ choices: { name: fixture.projectName } }));
    }
    const oid = await fixture.advanceFile('src/after-legacy-ack.css', '/* Next Git source change */');
    if (mode === 'missing receipt' || mode === 'unacknowledged receipt' || mode === 'corrupt receipt') {
      await refusedByAll(fixture, scheduler, settled.lastCommitOid);
      expect(await fixture.read('design.manifest.json')).toEqual(overwritten);
    } else {
      await synchronizedBy(fixture, scheduler, mode === 'outbound successor' || mode === 'post-upgrade CSS' ? 'background' : mode, oid);
      expect(JSON.parse((await fixture.read('design.manifest.json')).content)).toMatchObject({
        name: fixture.projectName, description,
      });
    }
  }, { linked: false, selection: 'omitted' });
}, 60_000);

async function publishPinnedSystem(fixture: Fixture, revision: string | null) {
  const { fx, workingCopyId, headers } = fixture;
  const system = await fx.success('design_create_design_system', { name: 'Pinned system' }, headers);
  const designSystemRoot = fx.editor.workspace.designSystemRoot(system.systemId);
  await gitFixtureCommand(designSystemRoot, 'init', '--template=');
  await gitFixtureCommand(designSystemRoot, 'add', '--all', '--', '.');
  await gitFixtureCommand(designSystemRoot, 'commit', '--no-verify', '-m', 'Known shared catalog');
  const { contentRevision } = await fx.success('design_set_project_design_system', {
    workingCopyId, expectedRevision: revision, designSystemId: system.systemId,
  }, headers);
  await expect.poll(async () => (await binding(fixture)).syncedRevision, { timeout: 15_000 }).toBe(contentRevision);
  const { designSystem: pin } = designLockSchema.parse(JSON.parse((await fixture.read('design.lock.json')).content));
  expect(pin).toMatchObject({ systemId: system.systemId, commitSha: await gitFixtureCommand(designSystemRoot, 'rev-parse', 'HEAD') });
  return { system, designSystemRoot, contentRevision, pin };
}

it.each(syncModes)('preserves the v29 published Git system pin through %s after an immediate Studio rename', async mode => {
  await withImport(async fixture => {
    const { fx, workingCopyId, headers } = fixture;
    const imported = await binding(fixture);
    const { system, designSystemRoot, contentRevision, pin } = await publishPinnedSystem(fixture, imported.syncedRevision);
    expect(await useLegacyBaseline(fixture, imported)).toHaveLength(1);
    const scheduler = await upgradeV29(fixture);
    const name = 'Studio rename before first incoming sync';
    const renamed = await fx.success('design_update_project', { workingCopyId, expectedRevision: contentRevision, name }, headers);
    await expect.poll(async () => (await binding(fixture)).syncedRevision, { timeout: 15_000 }).toBe(renamed.contentRevision);
    expect((await binding(fixture)).importBaseline).toContainEqual(expect.objectContaining({
      path: 'design.lock.json', fields: ['designSystem'], localHash: (await fixture.read('design.lock.json')).hash,
    }));
    const description = 'Upstream selected a different system';
    const oid = await fixture.advance(description);
    await synchronizedBy(fixture, scheduler, mode, oid);
    const manifest = await fx.editor.workspace.readManifest(workingCopyId);
    expect(manifest).toMatchObject({ name, description, designSystemRef: { systemId: system.systemId } });
    expect(designLockSchema.parse(JSON.parse((await fixture.read('design.lock.json')).content)).designSystem).toEqual(pin);
    const copy = (await fx.editor.workspace.listWorkingCopies()).find(copy => copy.workingCopyId === workingCopyId);
    if (!copy) throw new Error('Missing imported working copy');
    await expect(validatePublication(copy.rootPath, manifest.projectId, undefined, false, undefined, { designSystemRoot }))
      .resolves.toMatchObject({ system: { gitCommit: pin?.commitSha } });
  }, { linked: false, selection: 'omitted', staticCoverage: true });
}, 70_000);

const extendedConvergenceCases = [
  ...syncModes.map(mode => ({ publication: 'rename' as const, mode })),
  ...syncModes.map(mode => ({ publication: 'system selection' as const, mode })),
  { publication: 'rename', mode: 'missing receipt' },
  { publication: 'system selection', mode: 'unacknowledged receipt' },
  { publication: 'rename', mode: 'tampered receipt' },
  { publication: 'system selection', mode: 'broken revision link' },
] as const;

it.each(extendedConvergenceCases)('recovers a v29 converged import with an acknowledged $publication through $mode', async ({ publication, mode }) => {
  await withImport(async fixture => {
    const { fx, workingCopyId, projectKey, headers } = fixture;
    const imported = await binding(fixture);
    const normalized = await fixture.read('design.manifest.json');
    const convergence = await fixture.advanceFile('design.json', normalized.content);
    await settleV29(fixture, convergence);
    expect(await binding(fixture)).toMatchObject({ lastCommitOid: convergence, syncedRevision: imported.syncedRevision });

    if (mode === 'refresh' || mode === 'pull') {
      // The publication's base can be several acknowledgments after convergence.
      await postUpgradeCss(fixture);
      const css = { path: 'src/accepted-before-publication.css', expectedHash: null, content: '/* Intermediate v29 change */' };
      await settleV29(fixture, await fixture.advanceFile(css.path, css.content), css);
    }
    const publicationBase = await binding(fixture);
    const name = 'Studio name published before upgrade';
    const system = publication === 'system selection' ? await publishPinnedSystem(fixture, publicationBase.syncedRevision) : undefined;
    if (publication === 'rename') {
      const renamed = await fx.success('design_update_project', { workingCopyId, expectedRevision: publicationBase.syncedRevision, name }, headers);
      await expect.poll(async () => (await binding(fixture)).syncedRevision, { timeout: 15_000 }).toBe(renamed.contentRevision);
    }
    const published = await binding(fixture);
    if (!published.lastCommitOid) throw new Error('Missing acknowledged Studio publication');
    expect(published.lastCommitOid).not.toBe(publicationBase.lastCommitOid);
    expect(await useLegacyBaseline(fixture, imported)).toHaveLength(1);
    const scheduler = await upgradeV29(fixture, db => {
      expect(db.prepare('SELECT state, manifest_of_paths AS files, result_revision AS revision FROM source_intents WHERE incoming_oid = ?')
        .get(convergence)).toMatchObject({ state: 'applied', files: '[]', revision: imported.syncedRevision });
      expect(db.prepare(`SELECT j.base_oid AS baseOid, file.value ->> '$.beforeHash' AS beforeHash
        FROM git_jobs j JOIN source_intents i ON i.id = j.intent_id, json_each(i.manifest_of_paths) AS file
        WHERE j.project_key = ? AND j.commit_oid = ? AND j.state = 'synced' AND file.value ->> '$.path' = ?`)
        .get(projectKey, published.lastCommitOid, normalized.path)).toMatchObject({
        baseOid: publicationBase.lastCommitOid, beforeHash: normalized.hash,
      });
      if (mode === 'missing receipt') db.prepare('DELETE FROM source_intents WHERE incoming_oid = ?').run(convergence);
      if (mode === 'unacknowledged receipt') db.prepare("UPDATE source_intents SET state = 'aborted' WHERE incoming_oid = ?").run(convergence);
      if (mode === 'tampered receipt') db.prepare('UPDATE source_intents SET manifest_hash = ? WHERE incoming_oid = ?')
        .run(hashBytes('Unverified receipt'), convergence);
      if (mode === 'broken revision link') db.prepare('UPDATE source_intents SET base_revision = ?, result_revision = ? WHERE incoming_oid = ?')
        .run(published.syncedRevision, published.syncedRevision, convergence);
    });
    const oid = await fixture.advanceFile('src/after-v29-publication.css', '/* Independent Git edit after upgrade */');
    if (mode !== 'background' && mode !== 'refresh' && mode !== 'pull') {
      const files = await Promise.all([fixture.read('design.manifest.json'), fixture.read('design.lock.json')]);
      await refusedByAll(fixture, scheduler, published.lastCommitOid);
      expect(await Promise.all([fixture.read('design.manifest.json'), fixture.read('design.lock.json')])).toEqual(files);
      return;
    }
    await synchronizedBy(fixture, scheduler, mode, oid);
    if (system) {
      const next = await fixture.advance('Upstream selected a different system');
      await synchronizedBy(fixture, scheduler, mode, next);
      const manifest = await fx.editor.workspace.readManifest(workingCopyId);
      expect(manifest).toMatchObject({ name: fixture.projectName, designSystemRef: { systemId: system.system.systemId } });
      expect(designLockSchema.parse(JSON.parse((await fixture.read('design.lock.json')).content)).designSystem).toEqual(system.pin);
      await expect(validatePublication(await workingCopyRoot(fixture), manifest.projectId, undefined, false, undefined, {
        designSystemRoot: system.designSystemRoot,
      })).resolves.toMatchObject({ system: { gitCommit: system.pin?.commitSha } });
    } else {
      const manifest = await fx.editor.workspace.readManifest(workingCopyId);
      const next = await fixture.advanceFile('design.json', jsonText({ ...manifest, name: 'Upstream name after upgrade' }));
      await synchronizedBy(fixture, scheduler, mode, next);
      expect(await fx.editor.workspace.readManifest(workingCopyId)).toMatchObject({ name });
    }
  }, { linked: false, selection: 'omitted', staticCoverage: true });
}, 85_000);

async function changeSharedSystem(fixture: Fixture) {
  const { fx, system, workingCopyId } = fixture;
  if (!system) throw new Error('Missing shared design system');
  const before = await fx.editor.workspace.revision(workingCopyId);
  await expect(fx.editor.workspace.openCanonicalSnapshot(workingCopyId, before.contentRevision, { requireSaved: true }))
    .rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await updateSharedCatalog(fixture, system);
  const after = await fx.editor.workspace.revision(workingCopyId);
  expect(after.contentRevision).not.toBe(before.contentRevision);
  const owned = (files: typeof before.files) => files.filter(file => !file.path.startsWith('design-system/'));
  expect(owned(after.files)).toEqual(owned(before.files));
}

async function updateSharedCatalog({ fx, headers }: Fixture, system: { systemId: string; contentRevision: string }) {
  const original = await readFile(path.join(fx.editor.workspace.designSystemRoot(system.systemId), 'system.json'), 'utf8');
  await fx.success('design_apply_design_system_files', {
    systemId: system.systemId, expectedRevision: system.contentRevision, changes: [{ path: 'system.json',
      expectedHash: hashBytes(original), content: jsonText({ ...JSON.parse(original), name: 'Independent shared system update' }) }],
  }, headers);
}

it.each(syncModes)('syncs through %s after a shared system edit without a saved project snapshot', async mode => {
  const size = 22 * 1024 * 1024;
  await withImport(async (fixture, scheduler) => {
    const before = await binding(fixture);
    expect(before.syncedOwnedDigest).toMatch(/^sha256:/u);
    if (mode !== 'refresh') await useLegacyBaseline(fixture, before);
    await changeSharedSystem(fixture);
    if (mode === 'background') await fixture.advanceFile('assets/sync-payload.bin', randomBytes(size));
    const oid = await fixture.advanceFile('src/after-system-edit.css', '/* Git change separate from the design system */');
    const bytesBefore = fixture.provider.uploadPackBytes;
    await synchronizedBy(fixture, scheduler, mode, oid);
    if (mode === 'background') {
      expect(fixture.provider.uploadPackBytes - bytesBefore).toBeGreaterThanOrEqual(size);
      expect(fixture.provider.uploadPackBytes - bytesBefore).toBeLessThan(size + 1024 * 1024);
    }
  }, { linked: false, selection: 'shared', payload: mode === 'background' ? randomBytes(size) : undefined });
}, 90_000);

it('rejects edited, extra and missing owned paths in a legacy shared-system project', async () => {
  await withImport(async fixture => {
    const before = await binding(fixture);
    await useLegacyBaseline(fixture, before);
    await changeSharedSystem(fixture);
    const copies = await fixture.fx.editor.workspace.listWorkingCopies();
    const copy = copies.find(copy => copy.workingCopyId === fixture.workingCopyId);
    if (!copy) throw new Error('Missing imported working copy');
    const tracked = path.join(copy.rootPath, 'src/coverage-samples.md');
    const untracked = path.join(copy.rootPath, 'src/local-extra.css');
    const original = await readFile(tracked);
    const oid = await fixture.advanceFile('src/new-upstream.css', '/* Unrelated Git edit */');
    const rejects = async () => {
      expect(await refresh(fixture)).toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
      expect((await binding(fixture)).lastCommitOid).toBe(before.lastCommitOid);
    };
    const edit = Buffer.concat([original, Buffer.from('\n/* Studio edit */')]);
    await writeFile(tracked, edit);
    await rejects();
    expect(await readFile(tracked)).toEqual(edit);
    await writeFile(tracked, original);
    await writeFile(untracked, '/* Added in Studio */');
    await rejects();
    expect(await readFile(untracked, 'utf8')).toBe('/* Added in Studio */');
    await rm(untracked);
    await rm(tracked);
    await rejects();
    await expect(access(tracked)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(tracked, original);
    expect(await refresh(fixture)).toMatchObject({ status: 'synced' });
    expect((await binding(fixture)).lastCommitOid).toBe(oid);
  }, { linked: false, selection: 'shared' });
}, 60_000);

it('finishes a saved normalized update with its recalculated baseline after a restart', async () => {
  await withImport(async (fixture, scheduler) => {
    const { fx, headers, projectKey } = fixture;
    const before = await binding(fixture);
    const oid = await fixture.advance('Saved before interruption');
    const store = fx.store;
    const send = store.gitSync.bind(store);
    const fault = vi.spyOn(store, 'gitSync').mockImplementation((input, ...args) => input.action === 'finishIntent'
      ? Promise.reject(new Error('Interrupted incoming commit')) : send(input, ...args));
    try {
      await scheduler.check();
      expect(JSON.parse((await fixture.read('design.manifest.json')).content)).toMatchObject({ description: 'Saved before interruption' });
      expect(await binding(fixture)).toEqual(before);
      expect(await store.gitSync({ action: 'preparedIntents', after: 0, incomingProjectKey: projectKey })).toHaveLength(1);
    } finally { fault.mockRestore(); }
    await fx.restart();
    const recovered = await binding(fixture);
    expect(recovered.lastCommitOid).toBe(oid);
    expect(recovered.importBaseline).toHaveLength(2);
    expect(recovered.importBaseline).not.toEqual(before.importBaseline);
    expect(result(await fx.raw(autoEndpoint(fixture), headers), gitAutoSyncViewSchema))
      .toMatchObject({ status: 'synced', lastErrorCode: null, lastSyncedAt: expect.any(Number) });
  });
}, 45_000);

it.each(['design.manifest.json', 'design.lock.json', 'src/portal.css'])('keeps a local edit to %s when Git advances', async file => {
  await withImport(async (fixture, scheduler) => {
    const { fx, workingCopyId, headers, projectKey } = fixture;
    const before = await binding(fixture);
    const copy = (await fx.editor.workspace.listWorkingCopies()).find(value => value.workingCopyId === workingCopyId);
    if (!copy) throw new Error('Working copy is missing');
    const paths = (await fx.editor.workspace.revision(workingCopyId)).files;
    const source = file.startsWith('src/') ? paths.find(value => value.path.startsWith('src/') && value.path.endsWith('.css'))?.path : file;
    if (!source) throw new Error('Fixture stylesheet is missing');
    const { content } = await fixture.read(source);
    const edit = source === 'design.manifest.json'
      ? JSON.stringify({ ...manifestSchema.parse(JSON.parse(content)), description: 'Local description' })
      : source === 'design.lock.json'
        ? JSON.stringify({ ...designLockSchema.parse(JSON.parse(content)), dependencies: { example: 'Local version' } })
        : content + '\n/* Local edit */\n';
    await writeFile(path.join(copy.rootPath, source), edit);
    const expectedRevision = (await fx.editor.workspace.revision(workingCopyId)).contentRevision;
    expect(expectedRevision).not.toBe(before.syncedRevision);
    await fixture.advance('Conflicting upstream metadata');
    await scheduler.check();
    expect(result(await fx.raw(autoEndpoint(fixture), headers), gitAutoSyncViewSchema))
      .toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
    expect(result(await fx.raw(autoEndpoint(fixture), headers, 'POST', { expectedVersion: before.version }), gitAutoSyncViewSchema))
      .toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
    const endpoint = externalIntegrationApi.binding(projectKey);
    expect(errorCode(await fx.raw(endpoint + '/pull', { ...headers, ...matchVersion(before.version) }, 'POST', { expectedRevision })))
      .toBe('git_non_fast_forward_conflict');
    expect(result(await fx.raw(endpoint, headers), gitBindingViewSchema).binding?.lastCommitOid).toBe(before.lastCommitOid);
    expect((await fixture.read(source)).content).toBe(edit);
    expect(await binding(fixture)).toEqual(before);
  });
}, 45_000);
