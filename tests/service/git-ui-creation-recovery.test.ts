import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { externalIntegrationApi, gitProfileSchema, pendingGitPublicationSchema, uiLibraryViewSchema } from '../../src/contracts/external-integrations.js';
import { systemsPath, uiLibraryPath } from '../../src/contracts/system-ui-library.js';
import { readDesignSystem } from '../../src/project/design-system-transaction.js';
import { hashBytes } from '../../src/project/paths.js';
import { RemoteRef } from '../../src/service/external/git/remote-ref.js';
import { UiSeedJournal } from '../../src/service/external/git/ui-seed-journal.js';
import { uiPackageSeed } from '../../src/service/external/git/ui-package-seed.js';
import * as staging from '../../src/service/external/system-create-staging.js';
import { errorCode, login, result, sessionHeaders } from '../fixtures/external-account.js';
import { fixtureEmail } from '../fixtures/external-editor.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationFixture, importProfile } from '../fixtures/git-creation.js';
import { gitCreationHttp, importedSystem } from '../fixtures/git-creation-http.js';

const publications = externalIntegrationApi.publications;
const pendingSchema = z.array(pendingGitPublicationSchema);
const separateRepository = 'alpha/design-b';
const selection = (profileId: string, expectedRemoteOid: string | null, initializeIfEmpty: boolean) => ({
  mode: 'git_ui_package', profileId, repositoryId: '20', repositoryPath: separateRepository, branch: 'main',
  subdir: 'kit', initializeIfEmpty, expectedRemoteOid,
});

it('replays a standalone abandonment after the file reservation is gone and Git is unavailable', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const systemId = 'abandon-standalone';
    const input = { name: 'Abandon standalone', slug: systemId, uiLibrary: selection(profile.id, null, true) };
    const push = RemoteRef.prototype.push;
    const lost = vi.spyOn(RemoteRef.prototype, 'push').mockImplementationOnce(async function (this: RemoteRef, ...args) {
      await push.apply(this, args);
      throw new Error('Connection closed after the seed was pushed');
    });
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { lost.mockRestore(); }
    const remote = path.join(fixture.provider.directory, separateRepository + '.git');
    const oid = await gitFixtureCommand(remote, 'rev-parse', 'main');
    await gitFixtureCommand(remote, 'update-ref', '-d', 'refs/heads/main');
    const workspace = external.editor.workspace;
    const marker = path.join(workspace.workspaceRoot, 'systems', '.reservations', systemId);
    const owner = await readFile(marker, 'utf8');
    const decision = { action: 'abandon', target: 'ui', systemId, oid, expectedHead: null };
    const decide = () => http.request(publications, 'POST', decision);
    const store = external.store;
    const integrate = store.integration.bind(store);
    let interrupted = false;
    const interrupt = vi.spyOn(store, 'integration').mockImplementation(async (input, ...args) => {
      if (input.action === 'releaseSystem' && input.owner === owner) {
        await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
        interrupted = true;
        throw new Error('Stopped after deleting the file reservation');
      }
      return integrate(input, ...args);
    });
    try { expect((await decide()).status).toBeGreaterThanOrEqual(500); }
    finally { interrupt.mockRestore(); }
    expect(interrupted).toBe(true);
    expect(result(await http.request(publications), pendingSchema)).toMatchObject([{ target: 'ui', phase: 'abandoning', oid }]);
    const dir = path.join(workspace.stateDir, 'git-ui-publications');
    expect((await readdir(dir)).filter(file => file.endsWith('.abandoned'))).toHaveLength(1);
    expect(await store.integration({ action: 'readSeedPin', key: 'ui:' + systemId })).toMatchObject({ oid });
    fixture.provider.hideRepository(20);

    await external.restart();
    expect(result(await http.request(publications), pendingSchema)).toEqual([]);
    expect((await decide()).status).toBe(200);
    expect((await http.request(publications, 'POST', { ...decision, expectedHead: oid })).status).toBe(409);
    expect(await external.store.integration({ action: 'checkSystemReservation', systemId, owner,
      destination: hashBytes(path.join(workspace.workspaceRoot, 'systems', systemId)) })).toBe(false);
    expect(await external.store.integration({ action: 'readSeedPin', key: 'ui:' + systemId })).toBeNull();
    expect(await external.store.access({ action: 'readSystem', systemId })).toBeNull();
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('clears a stale ready-package CAS and recovers the retried creation after the binding commits', async () => {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    for (const [file, content] of uiPackageSeed('@helpra/ui')) await fixture.provider.advanceMain(20, 'kit/' + file, content);
    const oid = await gitFixtureCommand(path.join(fixture.provider.directory, separateRepository + '.git'), 'rev-parse', 'main');
    const systemId = 'ready-library-cas';
    const input = { name: 'Ready package', slug: systemId, uiLibrary: selection(profile.id, oid, false) };
    const store = external.store;
    const workspace = external.editor.workspace;
    const integrate = store.integration.bind(store);
    const nextSecret = 'rotated-ready-fixture-token';
    let rotated = false;
    const rotate = vi.spyOn(store, 'integration').mockImplementation(async (input, ...args) => {
      const binding = input.action === 'setUiBinding' ? input : input.action === 'prepareUiEdit' ? input.receipt.binding : undefined;
      if (!rotated && binding?.systemId === systemId) {
        if (!profile.account) throw new Error('Missing profile account');
        fixture.provider.rotateToken(nextSecret);
        const saved = await integrate({ action: 'saveGitProfile', id: profile.id, expectedVersion: profile.version, now: Date.now(),
          profile: { label: profile.label, provider: profile.provider, baseOrigin: profile.baseOrigin,
            secret: nextSecret, account: profile.account, tokenPermission: profile.tokenPermission } });
        expect(saved.state).toBe('saved');
        rotated = true;
      }
      return integrate(input, ...args);
    });
    try {
      const stale = await http.request(systemsPath, 'POST', input);
      expect(stale.status, stale.body).toBe(409);
      expect(errorCode(stale)).toBe('integration_conflict');
      expect(rotated).toBe(true);
    } finally { rotate.mockRestore(); }
    expect((await workspace.listDesignSystems()).some(row => row.systemId === systemId)).toBe(false);
    expect(await store.access({ action: 'readSystem', systemId })).toBeNull();
    expect(await store.integration({ action: 'readUiBinding', systemId })).toBeNull();
    expect(await store.integration({ action: 'readSeedPin', key: 'ui:' + systemId })).toBeNull();

    const failRegistration = vi.spyOn(workspace, 'registerDesignSystem').mockRejectedValueOnce(new Error('Stopped after the binding CAS'));
    try {
      expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500);
      expect(failRegistration).toHaveBeenCalledOnce();
    } finally { failRegistration.mockRestore(); }
    expect(await store.integration({ action: 'readUiBinding', systemId })).toMatchObject({ oid, version: 1 });
    expect(await store.access({ action: 'readSystem', systemId })).toBeNull();
    fixture.provider.hideRepository(20);

    await external.restart();
    const replay = await http.request(systemsPath, 'POST', input);
    expect(replay.status, replay.body).toBe(201);
    expect(result(replay, importedSystem)).toMatchObject({ systemId, available: true });
    expect((await external.editor.workspace.listDesignSystems()).filter(row => row.systemId === systemId)).toHaveLength(1);
    expect(result(await http.request(uiLibraryPath(systemId)), uiLibraryViewSchema)).toMatchObject({
      mode: 'git_ui_package', available: true, version: 1, binding: { repositoryId: '20' },
    });
    expect(await external.store.integration({ action: 'readSeedPin', key: 'ui:' + systemId })).toBeNull();
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it.each(['owned', 'replaced'] as const)('journals the staging inode before writing and recovers a %s directory', async kind => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const workspace = external.editor.workspace;
    const systemId = 'staging-before-write';
    const input = { name: 'Interrupted staging', slug: systemId, uiLibrary: selection(profile.id, null, true) };
    const receipt = path.join(workspace.stateDir, 'git-ui-publications', hashBytes(systemId).slice(7) + '.json');
    const original = staging.stageSystemSeed;
    let root: string | undefined;
    let boundaryFailure: unknown;
    const interrupt = vi.spyOn(staging, 'stageSystemSeed').mockImplementationOnce(async (destination, input, managed, library, journal) => {
      if (!journal) throw new Error('Missing staging journal');
      try {
        await original(destination, input, managed, library, {
          ...journal,
          beforeWrite: async location => {
            await journal.beforeWrite(location);
            const { staging: stagePath, identity } = location;
            expect(JSON.parse(await readFile(receipt, 'utf8'))).toMatchObject({
              systemId, phase: 'staging', creation: { owner: journal.owner, location: { staging: stagePath, identity, destination } },
            });
            expect(await staging.systemRootIdentity(stagePath)).toBe(identity);
            expect(await readdir(stagePath)).toEqual([]);
            root = stagePath;
          },
        });
      } catch (error) {
        boundaryFailure = error;
        throw error;
      }
      throw new Error('Stopped after writing staging files');
    });
    const stopCleanup = vi.spyOn(UiSeedJournal.prototype, 'clear').mockRejectedValueOnce(new Error('Process stopped before cleanup'));
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { interrupt.mockRestore(); stopCleanup.mockRestore(); }
    if (boundaryFailure) throw boundaryFailure;
    if (!root) throw new Error('Missing journaled staging directory');
    expect(await readdir(root)).toContain('system.json');
    if (kind === 'replaced') {
      await rename(root, root + '-original');
      await mkdir(root);
      await writeFile(path.join(root, 'keep.txt'), 'foreign');
    }
    await external.restart();
    expect((await http.request(publications)).status).toBe(200);
    await expect(readFile(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
    if (kind === 'owned') await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(path.join(root, 'keep.txt'), 'utf8')).toBe('foreign');
    expect(await external.store.access({ action: 'readSystem', systemId })).toBeNull();
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

async function readyPackage() {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    for (const [file, content] of uiPackageSeed('@helpra/ui')) await fixture.provider.advanceMain(20, 'kit/' + file, content);
    const oid = await gitFixtureCommand(path.join(fixture.provider.directory, separateRepository + '.git'), 'rev-parse', 'main');
    return { fixture, external, http, oid, uiLibrary: selection(profile.id, oid, false),
      close: async () => { await http.close(); await fixture.close(); } };
  } catch (error) {
    await http.close();
    await fixture.close();
    throw error;
  }
}

it.each(['before CAS', 'after CAS'] as const)('recovers a ready creation interrupted %s with a demoted author', async phase => {
  const app = await readyPackage();
  try {
    const { external, http, uiLibrary, oid } = app;
    const systemId = 'demoted-ready-author';
    const store = external.store;
    const integrate = store.integration.bind(store);
    const library = await external.editor.git.uiLibraries();
    const pause = phase === 'before CAS' ? vi.spyOn(store, 'integration').mockImplementation((input, ...args) => {
      if (input.action === 'setUiBinding' && input.systemId === systemId) throw new Error('Stopped before the binding CAS');
      return integrate(input, ...args);
    }) : vi.spyOn(library, 'activate').mockRejectedValueOnce(new Error('Stopped after the binding CAS'));
    try {
      expect((await http.request(systemsPath, 'POST', { name: 'Ready author', slug: systemId, uiLibrary })).status).toBeGreaterThanOrEqual(500);
    } finally { pause.mockRestore(); }
    const binding = await store.integration({ action: 'readUiBinding', systemId });
    if (phase === 'before CAS') expect(binding).toBeNull();
    else expect(binding).toMatchObject({ oid });
    expect(await store.integration({ action: 'hasSystemReservation', systemId })).toBe(true);

    const { admin, designer } = external.memberIds;
    expect(await store.account({ action: 'changePersonRole', actorId: admin, userId: designer, version: 1,
      role: { globalRole: 'Admin', defaultRole: null }, now: Date.now() })).toBe('saved');
    expect(await store.account({ action: 'changePersonRole', actorId: designer, userId: admin, version: 1,
      role: { globalRole: 'Member', defaultRole: 'designer' }, now: Date.now() })).toBe('saved');
    app.fixture.provider.hideRepository(20);
    await external.restart();
    const headers = sessionHeaders(external, await login(external, fixtureEmail('designer')), false);
    expect(result(await external.raw(publications, headers), pendingSchema)).toEqual([]);
    const managed = await external.store.access({ action: 'readSystem', systemId });
    if (phase === 'before CAS') {
      expect(managed).toBeNull();
      expect(await external.store.integration({ action: 'readUiBinding', systemId })).toBeNull();
      expect((await external.editor.workspace.listDesignSystems()).some(row => row.systemId === systemId)).toBe(false);
    } else {
      expect(managed).toMatchObject({ createdByUserId: admin, archiveId: null });
      expect(result(await external.raw(uiLibraryPath(systemId), headers), uiLibraryViewSchema)).toMatchObject({
        mode: 'git_ui_package', available: true, version: 1,
      });
    }
    expect(await external.store.integration({ action: 'hasSystemReservation', systemId })).toBe(false);
    expect(await external.store.integration({ action: 'readSeedPin', key: 'ui:' + systemId })).toBeNull();
  } finally { await app.close(); }
}, 45_000);

it('replays a ready creation without a slug once after restart and admits a new request ID', async () => {
  const app = await readyPackage();
  try {
    const { external, http, uiLibrary } = app;
    const input = { name: 'Ready system with request ID', requestId: randomUUID(), uiLibrary };
    const fault = vi.spyOn(external.editor.workspace, 'registerDesignSystem').mockRejectedValueOnce(new Error('Stopped before registration'));
    try {
      const interrupted = await http.request(systemsPath, 'POST', input);
      expect(interrupted.status, interrupted.body).toBeGreaterThanOrEqual(500);
      expect(fault).toHaveBeenCalledOnce();
    } finally { fault.mockRestore(); }
    const [pending] = result(await http.request(publications), pendingSchema);
    expect(pending).toMatchObject({ phase: 'ready', bindingCommitted: true });
    await external.restart();
    const replay = await http.request(systemsPath, 'POST', input);
    expect(replay.status, replay.body).toBe(201);
    const { systemId } = result(replay, importedSystem);
    expect(systemId).toBe(pending?.systemId);
    const conflicting = await http.request(systemsPath, 'POST', { ...input, name: 'Different contents' });
    expect(conflicting.status, conflicting.body).toBe(409);
    expect(errorCode(conflicting)).toBe('operation_conflict');
    const independent = await http.request(systemsPath, 'POST', { ...input, requestId: randomUUID() });
    expect(independent.status, independent.body).toBe(201);
    expect(result(independent, importedSystem).systemId).not.toBe(systemId);
    expect((await external.editor.workspace.listDesignSystems()).filter(row => row.name === input.name)).toHaveLength(2);
  } finally { await app.close(); }
}, 45_000);

it.each([false, true])('reconciles an unfinished registered creation locally after a document edit (%s)', async editDocument => {
  const app = await readyPackage();
  try {
    const { external, http, uiLibrary, oid } = app;
    const systemId = 'ready-before-finalize';
    const library = await external.editor.git.uiLibraries();
    const fault = vi.spyOn(library, 'activate').mockRejectedValueOnce(new Error('Stopped after registering the system'));
    try {
      expect((await http.request(systemsPath, 'POST', { name: 'Ready before finalize', slug: systemId, uiLibrary })).status).toBeGreaterThanOrEqual(500);
      expect(fault).toHaveBeenCalledOnce();
    } finally { fault.mockRestore(); }
    const { revision } = await readDesignSystem(external.editor.workspace, systemId);
    const markdown = '# Notes saved before finalization\n';
    if (editDocument) {
      const edit = await external.op('design_upsert_ds_doc', { systemId, expectedRevision: revision,
        docPath: 'README.md', markdown }, http.headers);
      expect(edit.status, edit.body).toBe(200);
    }
    const edited = await readDesignSystem(external.editor.workspace, systemId);
    const archive = () => external.op('design_archive_design_system', { systemId, expectedRevision: edited.revision }, http.headers);
    const denied = await archive();
    expect(denied.status, denied.body).toBe(409);
    expect(errorCode(denied)).toBe('git_system_creation_pending_conflict');
    expect(denied.body).toContain('Resolve the pending design system creation in Git publications');
    const listed = await http.request(publications);
    expect(result(listed, pendingSchema)).toEqual([{
      target: 'ui', systemId, oid, expectedOid: oid, phase: 'ready', bindingCommitted: true,
      destination: { profileId: uiLibrary.profileId, repositoryId: '20', repositoryPath: separateRepository, branch: 'main', subdir: 'kit' },
    }]);
    expect(listed.body).not.toContain(external.editor.workspace.designSystemRoot(systemId));
    app.fixture.provider.hideRepository(20);

    const decision = { target: 'ui', systemId, oid };
    expect((await http.request(publications, 'POST', { ...decision, action: 'abandon', expectedHead: oid })).status).toBe(409);
    expect((await http.request(publications, 'POST', { ...decision, action: 'reconcile' })).status).toBe(200);
    await external.restart();
    expect(result(await http.request(publications), pendingSchema)).toEqual([]);
    expect(await external.store.integration({ action: 'readSeedPin', key: 'ui:' + systemId })).toBeNull();
    const reconciled = await readDesignSystem(external.editor.workspace, systemId);
    expect(reconciled.revision).toBe(edited.revision);
    if (editDocument) expect(await reconciled.text('README.md')).toBe(markdown);
    expect((await archive()).status).toBe(200);
  } finally { await app.close(); }
}, 45_000);

it('rejects an explicit slug together with a standalone request ID before reserving either system', async () => {
  const app = await readyPackage();
  try {
    const { external, http, uiLibrary } = app;
    const input = { name: 'Ready system with explicit ID', requestId: randomUUID(), uiLibrary };
    const slugs = ['explicit-ready-first', 'explicit-ready-second'];
    for (const slug of slugs) {
      const rejected = await http.request(systemsPath, 'POST', { ...input, slug });
      expect(rejected.status, rejected.body).toBe(400);
      expect(errorCode(rejected)).toBe('invalid_input');
      expect(await external.store.integration({ action: 'hasSystemReservation', systemId: slug })).toBe(false);
    }
    expect((await external.editor.workspace.listDesignSystems()).some(row => slugs.includes(row.systemId))).toBe(false);
    const accepted = await http.request(systemsPath, 'POST', input);
    expect(accepted.status, accepted.body).toBe(201);
    expect(result(await http.request(systemsPath, 'POST', input), importedSystem)).toEqual(result(accepted, importedSystem));
  } finally { await app.close(); }
}, 45_000);

it.each(['edited README', 'edited UI reference'] as const)('reconciles a renamed ready folder before registration with %s', async changed => {
  const app = await readyPackage();
  try {
    const { external, http, uiLibrary, oid } = app;
    const systemId = 'ready-renamed-before-registration';
    const workspace = external.editor.workspace;
    const fault = vi.spyOn(workspace, 'registerDesignSystem').mockRejectedValueOnce(new Error('Stopped after rename'));
    try {
      expect((await http.request(systemsPath, 'POST', { name: 'Renamed ready system', slug: systemId, uiLibrary })).status).toBe(503);
      expect(fault).toHaveBeenCalledOnce();
    } finally { fault.mockRestore(); }
    const entry = (await workspace.listDesignSystems()).find(row => row.systemId === systemId);
    expect(entry).toBeUndefined();
    const root = path.join(workspace.workspaceRoot, 'systems', systemId);
    const readme = 'README saved after rename\n';
    await writeFile(path.join(root, 'README.md'), readme);
    const descriptor = path.join(root, 'system.json');
    const original = await readFile(descriptor, 'utf8');
    app.fixture.provider.hideRepository(20);
    const reconcile = () => http.request(publications, 'POST', { action: 'reconcile', target: 'ui', systemId, oid });
    if (changed === 'edited UI reference') {
      await writeFile(descriptor, JSON.stringify({ ...JSON.parse(original), uiLibrary: undefined }));
      const denied = await reconcile();
      expect(denied.status, denied.body).toBe(409);
      expect(errorCode(denied)).toBe('git_ui_library_descriptor_conflict');
      expect(workspace.designSystemRegistration(systemId)).toBeUndefined();
      expect(result(await http.request(publications), pendingSchema)).toMatchObject([{ systemId, phase: 'ready', bindingCommitted: true }]);
      await writeFile(descriptor, original);
    }
    const reconciled = await reconcile();
    expect(reconciled.status, reconciled.body).toBe(200);
    expect(workspace.designSystemRoot(systemId)).toBe(root);
    expect(await readFile(path.join(root, 'README.md'), 'utf8')).toBe(readme);
    expect(result(await http.request(publications), pendingSchema)).toEqual([]);
  } finally { await app.close(); }
}, 45_000);

it('keeps the ready receipt pending when a registered descriptor no longer matches the committed UI binding', async () => {
  const app = await readyPackage();
  try {
    const { external, http, uiLibrary, oid } = app;
    const systemId = 'ready-descriptor-conflict';
    const workspace = external.editor.workspace;
    const library = await external.editor.git.uiLibraries();
    const fault = vi.spyOn(library, 'activate').mockRejectedValueOnce(new Error('Stopped after registration'));
    try {
      expect((await http.request(systemsPath, 'POST', { name: 'Ready descriptor conflict', slug: systemId, uiLibrary })).status).toBe(503);
      expect(fault).toHaveBeenCalledOnce();
    } finally { fault.mockRestore(); }
    const original = await readDesignSystem(workspace, systemId);
    const edit = (revision: string, content: string) => external.op('design_apply_design_system_files', {
      systemId, expectedRevision: revision, changes: [{ path: 'system.json', content }],
    }, http.headers);
    const changed = await edit(original.revision, JSON.stringify({ ...original.system, uiLibrary: undefined }));
    expect(changed.status, changed.body).toBe(200);
    const reconcile = () => http.request(publications, 'POST', { action: 'reconcile', target: 'ui', systemId, oid });
    const denied = await reconcile();
    expect(denied.status, denied.body).toBe(409);
    expect(errorCode(denied)).toBe('git_ui_library_descriptor_conflict');
    expect(result(await http.request(publications), pendingSchema)).toMatchObject([{ systemId, phase: 'ready', bindingCommitted: true }]);
    expect(await external.store.integration({ action: 'readUiBinding', systemId })).toMatchObject({ oid });
    const receipts = path.join(workspace.stateDir, 'git-ui-publications');
    expect(await readdir(receipts)).not.toContain(hashBytes(systemId).slice(7) + '.json.done');

    const current = await readDesignSystem(workspace, systemId);
    const repaired = await edit(current.revision, JSON.stringify(original.system));
    expect(repaired.status, repaired.body).toBe(200);
    expect((await reconcile()).status).toBe(200);
    expect(result(await http.request(uiLibraryPath(systemId)), uiLibraryViewSchema)).toMatchObject({ mode: 'git_ui_package', version: 1, available: true });
  } finally { await app.close(); }
}, 45_000);
