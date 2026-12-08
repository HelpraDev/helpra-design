import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { GitAutoSyncScheduler } from '../../src/service/external/git/auto-sync.js';
import { gitAutoSyncViewSchema, externalIntegrationApi, gitImportPath, gitProfileSchema } from '../../src/contracts/external-integrations.js';
import { systemsPath } from '../../src/contracts/system-ui-library.js';
import { selectIncomingLibrary } from '../../src/service/external/git/system-incoming.js';
import { readDesignSystem } from '../../src/project/design-system-transaction.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { result } from '../fixtures/external-account.js';
import { gitCreationFixture, importProfile, importRepository, importSystemId } from '../fixtures/git-creation.js';
import { gitCreationHttp, importedProject, importedSystem, restorePreAutosyncSchema } from '../fixtures/git-creation-http.js';

async function fixture(excluded = false) {
  const git = await gitCreationFixture();
  if (excluded) for (const name of ['.gitignore', '.github/README.md', 'exports/readme.md']) {
    await git.provider.advanceMain(10, 'designs/system/' + name, 'Not part of the system baseline');
  }
  const http = await gitCreationHttp(git, 'external');
  try {
    const { external } = http;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const system = result(await http.request(systemsPath, 'POST', { name: 'Original system', uiLibrary: { mode: 'none' }, source: {
      profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir: 'designs/system',
    } }), importedSystem);
    const endpoint = systemsPath + '/' + system.systemId + '/git-sync';
    const status = async () => result(await http.request(endpoint), gitAutoSyncViewSchema);
    const sync = async () => {
      const run = async () => result(await http.request(endpoint, 'POST', {
        expectedVersion: (await status()).version,
      }), gitAutoSyncViewSchema);
      let view = await run();
      if (view.outcome === 'busy') await expect.poll(async () => {
        view = await run();
        return view.outcome;
      }).toBe('checked');
      return view;
    };
    return {
      git, http, external, system, status, close: async () => { try { await http.close(); } finally { await git.close(); } },
      sync,
      document: () => readDesignSystem(external.editor.workspace, system.systemId),
      readme: (contents: string) => git.provider.advanceMain(10, 'designs/system/README.md', contents),
    };
  } catch (error) {
    try { await http.close(); } finally { await git.close(); }
    throw error;
  }
}

it('recovers the Git baseline for a real design system when upgrading a v19 database', async () => {
  const fx = await fixture(true);
  try {
    const previous = await fx.document();
    await fx.external.stop();
    const database = new DatabaseSync(path.join(fx.external.stateDir, externalStateFiles.database));
    try {
      restorePreAutosyncSchema(database, 19);
    } finally { database.close(); }
    const oid = await fx.readme('Document after v19');
    await fx.external.restart();
    expect(await fx.sync()).toMatchObject({ status: 'synced', lastCheckedAt: expect.any(Number), lastSyncedAt: expect.any(Number) });
    const current = await fx.document();
    expect(await current.text('README.md')).toBe('Document after v19');
    expect(current.revision).not.toBe(previous.revision);
    const databaseAfter = new DatabaseSync(path.join(fx.external.stateDir, externalStateFiles.database), { readOnly: true });
    try {
      expect(databaseAfter.prepare('SELECT oid, synced_revision FROM git_system_sources WHERE system_id = ?').get(importSystemId))
        .toMatchObject({ oid, synced_revision: current.revision });
    } finally { databaseAfter.close(); }
  } finally { await fx.close(); }
}, 45_000);

it('resumes a design system whose files were saved before its SQLite transaction failed', async () => {
  const fx = await fixture();
  try {
    const store = fx.external.store;
    const send = store.integration.bind(store);
    const spy = vi.spyOn(store, 'integration').mockImplementation((input, ...args) =>
      input.action === 'finishSystemIncoming' ? Promise.reject(new Error('Storage fixture interrupted')) : send(input, ...args));
    try {
      const oid = await fx.readme('Snapshot persisted before restart');
      expect(await fx.sync()).toMatchObject({ status: 'error' });
      expect(await (await fx.document()).text('README.md')).toBe('Snapshot persisted before restart');
      expect(await store.integration({ action: 'readSystemIncoming', systemId: fx.system.systemId })).toMatchObject({ oid });
    } finally { spy.mockRestore(); }
    await fx.external.stop();
    await fx.external.restart();
    expect(await fx.sync()).toMatchObject({ status: 'synced' });
    expect(await fx.external.store.integration({ action: 'readSystemIncoming', systemId: fx.system.systemId })).toBeNull();
    expect(await (await fx.document()).text('README.md')).toBe('Snapshot persisted before restart');
  } finally { await fx.close(); }
}, 45_000);

it('keeps the incoming cache invalidation pending until activation can finish in the current process', async () => {
  const fx = await fixture();
  try {
    const libraries = await fx.external.editor.git.uiLibraries();
    const ensure = libraries.ensureActive.bind(libraries);
    const initial = fx.external.editor.git.systemVersion(fx.system.systemId);
    const notices = vi.fn();
    const stop = fx.external.editor.git.onChange(notices);
    const fault = vi.spyOn(libraries, 'ensureActive').mockImplementation(async id => {
      if ((await fx.external.store.integration({ action: 'readSystemIncoming', systemId: id }))?.committed) {
        throw new Error('Activation fixture interrupted');
      }
      await ensure(id);
    });
    try {
      const oid = await fx.readme('Awaiting cache invalidation');
      expect(await fx.sync()).toMatchObject({ status: 'error' });
      expect(await fx.external.store.integration({ action: 'readSystemIncoming', systemId: fx.system.systemId }))
        .toMatchObject({ oid, committed: true });
      expect(fx.external.editor.git.systemVersion(fx.system.systemId)).toBe(initial);
    } finally { fault.mockRestore(); }
    expect(await fx.sync()).toMatchObject({ status: 'synced' });
    stop();
    expect(fx.external.editor.git.systemVersion(fx.system.systemId)).not.toBe(initial);
    expect(await fx.external.store.integration({ action: 'readSystemIncoming', systemId: fx.system.systemId })).toBeNull();
    expect(notices.mock.calls.filter(([event]) => event.type === 'git-library-changed')).toHaveLength(1);
  } finally { await fx.close(); }
}, 45_000);

it('finishes a prepared incoming project intent on the next manual refresh in the same process', async () => {
  const git = await gitCreationFixture();
  const background = vi.spyOn(GitAutoSyncScheduler.prototype, 'start').mockReturnValue(undefined);
  const http = await gitCreationHttp(git, 'external').catch(async error => {
    background.mockRestore();
    await git.close();
    throw error;
  });
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    background.mockRestore();
    const subdir = 'designs/project';
    const project = result(await http.request(gitImportPath, 'POST', { kind: 'project', name: 'Incoming recovery project',
      source: { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir },
    }), importedProject);
    const remote = path.join(git.provider.directory, importRepository + '.git');
    const names = await gitFixtureCommand(remote, 'ls-tree', '-r', '--name-only', 'main', subdir);
    const file = names.split('\n').find(name => name.startsWith(subdir + '/src/') && name.endsWith('.css'));
    if (!file) throw new Error('Missing stylesheet fixture');
    const content = await gitFixtureCommand(remote, 'show', 'main:' + file);
    const endpoint = '/api/working-copies/' + project.workingCopyId + '/git-auto-sync';
    const { version } = result(await http.request(endpoint), gitAutoSyncViewSchema);
    const status = async () => result(await http.request(endpoint, 'POST', { expectedVersion: version }), gitAutoSyncViewSchema);
    const { designer } = external.memberIds;
    const target = (await external.store.access({ action: 'listTargets', userId: external.memberIds.admin }))
      .find(item => item.workingCopyId === project.workingCopyId);
    if (!target) throw new Error('Missing project access fixture');
    await external.store.access({ action: 'setMembership', projectKey: target.projectKey, userId: designer,
      expectedVersion: null, overrideRole: 'designer' });
    const member = await external.session('designer');
    expect((await external.raw(endpoint, member.headers, 'POST', { expectedVersion: version })).status).toBe(403);
    const run = external.store.gitSync.bind(external.store);
    const fault = vi.spyOn(external.store, 'gitSync').mockImplementation((input, ...args) => input.action === 'finishIntent'
      ? Promise.reject(new Error('Intent commit interrupted')) : run(input, ...args));
    const restartToken = external.store;
    try {
      await git.provider.advanceMain(10, file, content + '\n/* recovered incoming update */\n');
      expect(await status()).toMatchObject({ status: 'error' });
      expect(await external.store.gitSync({ action: 'preparedIntents', after: 0, incomingProjectKey: target.projectKey })).toHaveLength(1);
    } finally { fault.mockRestore(); }
    expect(await status()).toMatchObject({ status: 'synced' });
    expect(external.store).toBe(restartToken);
    expect(await external.store.gitSync({ action: 'preparedIntents', after: 0, incomingProjectKey: target.projectKey })).toEqual([]);
  } finally { background.mockRestore(); await http.close(); await git.close(); }
}, 45_000);

it('returns the new version on external HTTP 409 and keeps the source token stable when receipt cleanup is retried', async () => {
  const fx = await fixture();
  try {
    const endpoint = systemsPath + '/' + fx.system.systemId + '/git-sync';
    const current = result(await fx.http.request(endpoint), gitAutoSyncViewSchema);
    const conflict = await fx.http.request(endpoint, 'POST', { expectedVersion: (current.version ?? 0) + 1 });
    expect(conflict.status, conflict.body).toBe(409);
    expect(JSON.parse(conflict.body)).toMatchObject({ error: { code: 'git_binding_conflict', details: { view: { version: current.version } } } });
    const git = fx.external.editor.git;
    const store = fx.external.store;
    const original = store.integration.bind(store);
    const events = vi.fn();
    const stop = git.onChange(events);
    const fault = vi.spyOn(store, 'integration').mockImplementation((input, ...rest) => input.action === 'completeSystemIncoming'
      ? Promise.reject(new Error('Receipt cleanup interrupted')) : original(input, ...rest));
    const oid = await fx.readme('Updated after completion fault');
    let sent: string;
    try {
      expect(await fx.sync()).toMatchObject({ status: 'error' });
      sent = git.systemVersion(fx.system.systemId);
      expect(sent).toContain(oid);
      expect(await store.integration({ action: 'readSystemIncoming', systemId: fx.system.systemId })).toMatchObject({ committed: true });
    } finally { fault.mockRestore(); }
    expect(await fx.sync()).toMatchObject({ status: 'synced' });
    expect(git.systemVersion(fx.system.systemId)).toBe(sent);
    expect(await store.integration({ action: 'readSystemIncoming', systemId: fx.system.systemId })).toBeNull();
    expect(events.mock.calls.filter(([event]) => event.type === 'git-library-changed')).toHaveLength(1);
    stop();
  } finally { await fx.close(); }
}, 45_000);

it.each(['shared_package', 'git_ui_package'] as const)('keeps optional incoming %s files and rejects an unresolved legacy requirement', async kind => {
  const fx = await fixture();
  try {
    const descriptor = 'designs/system/system.json';
    const remote = path.join(fx.git.provider.directory, importRepository + '.git');
    const system = JSON.parse(await gitFixtureCommand(remote, 'show', 'main:' + descriptor));
    const reference = { kind, sourceId: 'missing-library', packageName: '@helpra/ui' };
    await fx.git.provider.advanceMain(10, descriptor, JSON.stringify({
      ...system, name: 'Optional descriptor received', uiLibrary: { ...reference, required: false },
    }));
    expect(await fx.sync()).toMatchObject({ status: 'synced' });
    const load = () => readDesignSystem(fx.external.editor.workspace, fx.system.systemId);
    expect((await load()).system).toMatchObject({ name: 'Optional descriptor received' });
    expect((await load()).system.uiLibrary).toBeUndefined();
    await fx.git.provider.advanceMain(10, descriptor, JSON.stringify({ ...system, name: 'Required', uiLibrary: reference }));
    expect(await fx.sync()).toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
    expect((await load()).system.name).toBe('Optional descriptor received');
  } finally { await fx.close(); }
}, 45_000);

it('keeps a selected optional library when incoming Git declares another unavailable optional source', () => {
  const selected = { kind: 'shared_package', sourceId: 'selected-library', required: false } as const;
  const incoming = { kind: 'git_ui_package', sourceId: 'remote-library', packageName: '@fixture/ui', required: false } as const;
  expect(selectIncomingLibrary(incoming, selected, true, false)).toEqual(selected);
});
