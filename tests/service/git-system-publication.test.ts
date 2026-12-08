import path from 'node:path';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { externalIntegrationApi, gitImportPath, gitInitialSourceUrl, gitInitialStateSchema, gitProfileSchema, gitPublicationPending, gitPublicationRecovery,
  gitSystemBindingSchema, gitSystemBindingUrl } from '../../src/contracts/external-integrations.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { archiveDesignSystem } from '../../src/project/design-system-lifecycle.js';
import { GitProcess, syncError } from '../../src/service/external/git/git-process.js';
import { gitSystemLifecycleWaitLimit } from '../../src/service/external/integrations/import-journal.js';
import { errorCode, matchVersion, result } from '../fixtures/external-account.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationHttp, importedSystem, restorePreAutosyncSchema } from '../fixtures/git-creation-http.js';
import { gitCreationFixture, importProfile, importRepository } from '../fixtures/git-creation.js';

async function withSystem(run: (fixture: Awaited<ReturnType<typeof setupSystem>>) => Promise<void>) {
  const fixture = await setupSystem();
  try { await run(fixture); }
  finally { try { await fixture.app.close(); } finally { await fixture.git.close(); } }
}

async function setupSystem() {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, 'external');
  try {
    const { request, external, headers } = app;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const { systemId } = result(await request(gitImportPath, 'POST', { kind: 'system', name: 'First publication',
      source: { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir: 'systems/new' },
    }), importedSystem);
    const { contentRevision } = await external.success('design_list_ds_docs', { systemId }, headers);
    const endpoint = gitInitialSourceUrl('system', systemId);
    const binding = gitSystemBindingUrl(systemId);
    const sourceState = () => external.store.integration({ action: 'readInitialSource', kind: 'system', targetId: systemId });
    return {
      git, app, external, headers, systemId, binding, endpoint, contentRevision,
      head: () => gitFixtureCommand(path.join(git.provider.directory, importRepository + '.git'), 'rev-parse', 'main'),
      bare: path.join(git.provider.directory, importRepository + '.git'),
      sync: (action: 'pull' | 'push') => request(endpoint, 'POST', { action }),
      sourceState, prepared: async () => (await sourceState())?.preparedOid,
      archive: () => external.op('design_archive_design_system', { systemId, expectedRevision: contentRevision }, headers),
      purge: (archiveId: string) => external.op('design_purge_design_system', { systemId, archiveId }, headers),
      unlink: async () => {
        const { version } = result(await request(binding), gitSystemBindingSchema);
        return request(binding, 'DELETE', {}, version);
      },
    };
  } catch (error) {
    try { await app.close(); } finally { await git.close(); }
    throw error;
  }
}

it('blocks lifecycle changes after losing the receive-pack response until Pull confirms the commit', () => withSystem(async fixture => {
  const { git, sync, prepared, head, archive, purge, unlink, external, systemId, contentRevision } = fixture;
  const complete = git.provider.interruptPush();
  try {
    const failed = await sync('push');
    expect(failed.status, failed.body).toBe(503);
    expect(errorCode(failed)).toBe('integration_network_unavailable');
    const commit = await prepared();
    expect(commit).toMatch(/^[a-f0-9]{40}$/u);
    expect(await head()).toBe(git.head);
    for (const attempt of [archive, () => purge('system-pending'), unlink, () => sync('pull')]) {
      const rejected = await attempt();
      expect(rejected.status, rejected.body).toBe(409);
      expect(errorCode(rejected)).toBe(gitPublicationPending.code);
      expect(rejected.body).toContain('Use Pull');
      expect(await prepared()).toBe(commit);
    }
    expect(await external.store.access({ action: 'readSystem', systemId })).toMatchObject({ archiveId: null });
    await complete(true);
    expect(await head()).toBe(commit);
    git.provider.protectBranch();
    expect(errorCode(await sync('push'))).toBe('git_branch_protected');
    const pulled = await sync('pull');
    expect(pulled.status, pulled.body).toBe(200);
    expect(result(pulled, gitInitialStateSchema)).toMatchObject({ sync: 'synced', lastCommitOid: commit });
    expect(await prepared()).toBeNull();
    const database = new DatabaseSync(path.join(external.stateDir, externalStateFiles.database), { readOnly: true });
    try {
      expect(database.prepare('SELECT oid, synced_revision FROM git_system_sources WHERE system_id = ?').get(systemId))
        .toMatchObject({ oid: commit, synced_revision: contentRevision });
    } finally { database.close(); }
    expect((await unlink()).status).toBe(200);
    const archived = result(await archive(), z.object({ archiveId: z.string() }));
    expect((await purge(archived.archiveId)).status).toBe(200);
    expect(await head()).toBe(commit);
  } finally { await complete(false); }
}));

it('preserves the single-attempt guard across restart even if an older build also began unlinking', () => withSystem(async fixture => {
  const { git, external, sync, prepared, head, unlink, systemId } = fixture;
  const complete = git.provider.interruptPush();
  try {
    expect(errorCode(await sync('push'))).toBe('integration_network_unavailable');
    const commit = await prepared();
    expect(commit).toMatch(/^[a-f0-9]{40}$/u);
    await external.stop();
    const database = new DatabaseSync(path.join(external.stateDir, externalStateFiles.database));
    try {
      expect(database.prepare('UPDATE git_system_sources SET unlink_pending = 1 WHERE system_id = ?').run(systemId).changes).toBe(1);
    } finally { database.close(); }
    await external.restart();
    expect(await prepared()).toBe(commit);
    expect(errorCode(await sync('pull'))).toBe(gitPublicationPending.code);
    git.provider.resumeNewPushes();
    const requests = receiveRequests(git);
    const retry = await sync('push');
    expect(errorCode(retry)).toBe(gitPublicationPending.code);
    expect(receiveRequests(git)).toBe(requests);
    expect(await head()).toBe(git.head);
    await complete(true);
    expect(await head()).toBe(commit);
    expect(result(await sync('pull'), gitInitialStateSchema).lastCommitOid).toBe(commit);
    expect(await prepared()).toBeNull();
    expect((await unlink()).status).toBe(200);
  } finally { await complete(false); }
}));

it('also guards a local design system while its first push outcome is unknown', async () => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, 'local');
  const complete = git.provider.interruptPush();
  try {
    const { request } = app;
    const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const { systemId } = result(await request(gitImportPath, 'POST', { kind: 'system', name: 'Local pending publication',
      source: { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir: 'systems/new' },
    }), importedSystem);
    const sync = (action: 'pull' | 'push') => request(gitInitialSourceUrl('system', systemId), 'POST', { action });
    const revision = result(await request('/api/operations/design_list_ds_docs', 'POST', { systemId }),
      z.object({ contentRevision: z.string() })).contentRevision;
    const archive = () => request('/api/operations/design_archive_design_system', 'POST', { systemId, expectedRevision: revision });
    const purge = (archiveId: string) => request('/api/operations/design_purge_design_system', 'POST', { systemId, archiveId });
    const binding = gitSystemBindingUrl(systemId);
    const unlink = async () => request(binding, 'DELETE', {}, result(await request(binding), gitSystemBindingSchema).version);
    expect(errorCode(await sync('push'))).toBe('integration_network_unavailable');
    for (const action of [archive, () => purge('system-pending'), unlink]) {
      const blocked = await action();
      expect(blocked.status, blocked.body).toBe(409);
      expect(errorCode(blocked)).toBe(gitPublicationPending.code);
    }
    await complete(true);
    expect(result(await sync('pull'), gitInitialStateSchema).sync).toBe('synced');
    expect((await unlink()).status).toBe(200);
    const { archiveId } = result(await archive(), z.object({ archiveId: z.string() }));
    expect((await purge(archiveId)).status).toBe(200);
  } finally {
    try { await complete(false); } finally { try { await app.close(); } finally { await git.close(); } }
  }
});

it('blocks a second send before and after a force-reset, then confirms the sole late update', () => withSystem(async fixture => {
  const { git, sync, prepared, head, bare, archive, purge, unlink } = fixture;
  const complete = git.provider.interruptPush();
  try {
    expect(errorCode(await sync('push'))).toBe('integration_network_unavailable');
    const commit = await prepared();
    expect(commit).toMatch(/^[a-f0-9]{40}$/u);
    git.provider.resumeNewPushes();
    const requests = receiveRequests(git);
    expect(errorCode(await sync('push'))).toBe(gitPublicationPending.code);
    expect(receiveRequests(git)).toBe(requests);
    const otherCommit = await git.provider.advanceMain(10, 'other/README.md', 'Published by another writer');
    for (const attempt of [() => sync('pull'), () => sync('push'), archive, () => purge('system-pending'), unlink]) {
      const rejected = await attempt();
      expect(rejected.status, rejected.body).toBe(409);
      expect(errorCode(rejected)).toBe(gitPublicationPending.code);
    }
    expect(await prepared()).toBe(commit);
    expect(await head()).toBe(otherCommit);
    await gitFixtureCommand(bare, 'update-ref', 'refs/heads/main', git.head, otherCommit);
    for (const attempt of [() => sync('push'), archive, () => purge('system-pending'), unlink]) {
      expect(errorCode(await attempt())).toBe(gitPublicationPending.code);
    }
    expect(receiveRequests(git)).toBe(requests);
    await complete(true);
    expect(await head()).toBe(commit);
    expect(result(await sync('pull'), gitInitialStateSchema)).toMatchObject({ sync: 'synced', lastCommitOid: commit });
    expect(await prepared()).toBeNull();
    expect((await unlink()).status).toBe(200);
    const { archiveId } = result(await archive(), z.object({ archiveId: z.string() }));
    expect((await purge(archiveId)).status).toBe(200);
    expect(await head()).toBe(commit);
  } finally { await complete(false); }
}));

it('lets only an Admin reconcile an archived design system before purging it', () => withSystem(async fixture => {
  const { git, external, endpoint, sync, prepared, purge, systemId, contentRevision } = fixture;
  const complete = git.provider.interruptPush();
  try {
    expect(errorCode(await sync('push'))).toBe('integration_network_unavailable');
    const commit = await prepared();
    expect(commit).toMatch(/^[a-f0-9]{40}$/u);
    // Recreate a persisted archive from before the lifecycle guard.
    const { archiveId } = await archiveDesignSystem(external.editor.workspace, { systemId, expectedRevision: contentRevision });
    expect(await external.store.access({ action: 'archiveSystem', systemId, archiveId, version: 1 })).toBe(true);
    expect(errorCode(await purge(archiveId))).toBe(gitPublicationPending.code);
    expect(errorCode(await sync('pull'))).toBe(gitPublicationPending.code);
    expect((await sync('push')).status).toBe(404);
    const { headers } = await external.session('designer');
    expect((await external.raw(endpoint, headers, 'POST', { action: 'pull' })).status).toBe(403);
    await complete(true);
    expect(result(await sync('pull'), gitInitialStateSchema)).toMatchObject({ sync: 'synced', lastCommitOid: commit });
    expect(await prepared()).toBeNull();
    expect((await purge(archiveId)).status).toBe(200);
    expect(await fixture.head()).toBe(commit);
  } finally { await complete(false); }
}));

it.each(['recent', 'explicit'] as const)('replays a legacy commit with %s timing and no bundle without releasing the guard', timing => withSystem(async fixture => {
  const { git, external, sync, prepared, head, endpoint, app, bare, systemId, archive, purge, unlink } = fixture;
  const complete = git.provider.interruptPush();
  try {
    expect(errorCode(await sync('push'))).toBe('integration_network_unavailable');
    const commit = await prepared();
    expect(typeof commit).toBe('string');
    if (!commit) throw new Error('Missing prepared commit');
    git.provider.resumeNewPushes();
    const database = new DatabaseSync(path.join(external.stateDir, externalStateFiles.database));
    try {
      expect(database.prepare("UPDATE git_system_sources SET initial_push_state = 'legacy' WHERE system_id = ?")
        .run(systemId).changes).toBe(1);
    } finally { database.close(); }
    const directory = path.join(external.editor.workspace.workspaceRoot, '.git-initial-publications');
    const [filename] = await readdir(directory);
    if (!filename) throw new Error('Missing bundle in fixture');
    const bundle = path.join(directory, filename);
    const checkout = path.join(git.provider.directory, 'checkout-10');
    await gitFixtureCommand(checkout, 'bundle', 'unbundle', bundle);
    const committedAt = await gitFixtureCommand(checkout, 'show', '-s', '--format=%cI', commit);
    const author = await gitFixtureCommand(checkout, 'show', '-s', '--format=%an', commit);
    await rm(bundle);
    expect(errorCode(await sync('pull'))).toBe(gitPublicationPending.code);
    expect(errorCode(await app.request(endpoint, 'POST', { action: 'push', recovery: { committedAt, author: 'Wrong author' } })))
      .toBe(gitPublicationRecovery.code);
    expect(await head()).toBe(git.head);
    expect(await prepared()).toBe(commit);
    const retry = timing === 'recent' ? await sync('push')
      : await app.request(endpoint, 'POST', { action: 'push', recovery: { committedAt, author } });
    expect(errorCode(retry)).toBe(gitPublicationPending.code);
    expect(await prepared()).toBe(commit);
    expect(await head()).toBe(commit);
    expect(errorCode(await sync('pull'))).toBe(gitPublicationPending.code);
    await gitFixtureCommand(bare, 'update-ref', 'refs/heads/main', git.head, commit);
    for (const attempt of [archive, () => purge('system-pending'), unlink]) {
      expect(errorCode(await attempt())).toBe(gitPublicationPending.code);
    }
    await complete(true);
    expect(await head()).toBe(commit);
    expect(errorCode(await sync('pull'))).toBe(gitPublicationPending.code);
    expect(await prepared()).toBe(commit);
  } finally { await complete(false); }
}));

function receiveRequests(git: Awaited<ReturnType<typeof gitCreationFixture>>) {
  return git.provider.traffic.filter(call => call.accepted && new URL(call.url).pathname.endsWith('/git-receive-pack')).length;
}

function rejectPush(bare: string) {
  const hook = path.join(bare, 'hooks', 'pre-receive');
  return writeFile(hook, '#!/bin/sh\nprintf "Policy rejected the update\\n" >&2\nexit 1\n', { mode: 0o755 })
    .then(() => () => rm(hook));
}

async function failParentCheck<T>(push: () => Promise<T>): Promise<T> {
  const read = GitProcess.prototype.text;
  const text = vi.spyOn(GitProcess.prototype, 'text').mockImplementation(function (this: GitProcess, args, options) {
    return args[0] === 'rev-list' && args[1] === '--parents'
      ? Promise.reject(syncError('git_unavailable')) : read.call(this, args, options);
  });
  try {
    const response = await push();
    expect(text.mock.calls.some(([args]) => args[0] === 'rev-list' && args[1] === '--parents')).toBe(true);
    return response;
  } finally { text.mockRestore(); }
}

async function failBeforeGitLaunch<T>(directory: string, push: () => Promise<T>): Promise<T> {
  const bytes = GitProcess.prototype.bytes;
  const stopped = new GitProcess(directory, AbortSignal.abort());
  const run = vi.spyOn(GitProcess.prototype, 'bytes').mockImplementation(function (this: GitProcess, args, options) {
    return bytes.call(options?.pushRef ? stopped : this, args, options);
  });
  try {
    const response = await push();
    expect(run.mock.calls.some(([, options]) => options?.pushRef)).toBe(true);
    return response;
  } finally { run.mockRestore(); }
}

it('keeps a failed local parent check out of the publication journal', () => withSystem(async fixture => {
  const { git, sync, sourceState, head, unlink, archive, purge } = fixture;
  expect(errorCode(await failParentCheck(() => sync('push')))).toBe('git_unavailable');
  expect(receiveRequests(git)).toBe(0);
  expect(await head()).toBe(git.head);
  expect(await sourceState()).toMatchObject({ preparedOid: null, pushState: null, lastCommitOid: null });
  expect(errorCode(await failBeforeGitLaunch(git.directory, () => sync('push')))).toBe('integration_network_unavailable');
  expect(receiveRequests(git)).toBe(0);
  expect(await sourceState()).toMatchObject({ preparedOid: null, pushState: null, lastCommitOid: null });
  expect(result(await sync('pull'), gitInitialStateSchema).sync).toBe('saved');
  expect(result(await sync('push'), gitInitialStateSchema).sync).toBe('synced');
  expect((await unlink()).status).toBe(200);
  const { archiveId } = result(await archive(), z.object({ archiveId: z.string() }));
  expect((await purge(archiveId)).status).toBe(200);
}));

it('clears a definite pre-receive rejection, allowing a sibling update and fresh push', () => withSystem(async fixture => {
  const { git, bare, sync, prepared, head, archive, purge, unlink } = fixture;
  const allowPush = await rejectPush(bare);
  const rejected = await sync('push');
  expect(errorCode(rejected)).toBe('git_push_rejected');
  expect(await head()).toBe(git.head);
  expect(await prepared()).toBeNull();
  await allowPush();
  const advanced = await git.provider.advanceMain(10, 'another/README.md', 'Unrelated update');
  expect(result(await sync('pull'), gitInitialStateSchema)).toMatchObject({ sync: 'saved', expectedRemoteOid: advanced });
  expect(result(await sync('push'), gitInitialStateSchema).sync).toBe('synced');
  expect(await prepared()).toBeNull();
  expect((await unlink()).status).toBe(200);
  const { archiveId } = result(await archive(), z.object({ archiveId: z.string() }));
  expect((await purge(archiveId)).status).toBe(200);
}));

it.each(['rejected', 'accepted'] as const)('finalizes the push after the initiating Admin logs out (%s)', outcome => withSystem(async fixture => {
  const { git, bare, external, endpoint, sourceState, head, sync, unlink, archive, purge } = fixture;
  // A different Admin, with a distinct session from the fixture's original Admin.
  const database = new DatabaseSync(path.join(external.stateDir, externalStateFiles.database));
  try {
    database.prepare("UPDATE users SET global_role = 'Admin', default_project_role = NULL WHERE id = ?").run(external.memberIds.designer);
  } finally { database.close(); }
  const { headers } = await external.session('designer');
  const allowPush = outcome === 'rejected' ? await rejectPush(bare) : undefined;
  const release = git.provider.pausePush();
  const pushing = external.raw(endpoint, headers, 'POST', { action: 'push' });
  let oid: string | null | undefined;
  try {
    await waitForReceive(git);
    const starting = await sourceState();
    expect(starting).toMatchObject({ pushState: 'single', lastCommitOid: null });
    oid = starting?.preparedOid;
    expect(oid).toMatch(/^[a-f0-9]{40}$/u);
    await expect(bounded(external.raw('/api/auth/session', headers, 'DELETE', {}))).resolves.toMatchObject({ status: 200 });
  } finally {
    release();
    await pushing;
  }
  expect((await pushing).status).toBe(401);
  const accepted = outcome === 'accepted';
  expect(await sourceState()).toMatchObject({ preparedOid: null, pushState: null, lastCommitOid: accepted ? oid : null });
  expect(await head()).toBe(accepted ? oid : git.head);
  expect(result(await sync('pull'), gitInitialStateSchema).sync).toBe(accepted ? 'synced' : 'saved');
  await allowPush?.();
  expect(result(await sync('push'), gitInitialStateSchema).sync).toBe('synced');
  expect((await unlink()).status).toBe(200);
  const { archiveId } = result(await archive(), z.object({ archiveId: z.string() }));
  expect((await purge(archiveId)).status).toBe(200);
}));

it.each(['acknowledged', 'interrupted'] as const)('keeps a migrated legacy preparation replayable until the %s send', delivery => withSystem(async fixture => {
  const { git, external, bare, sync, sourceState, head, purge } = fixture;
  const complete = git.provider.interruptPush();
  try {
    expect(errorCode(await sync('push'))).toBe('integration_network_unavailable');
    const commit = (await sourceState())?.preparedOid;
    expect(commit).toMatch(/^[a-f0-9]{40}$/u);
    await complete(false);
    await external.stop();
    const database = new DatabaseSync(path.join(external.stateDir, externalStateFiles.database));
    try {
      restorePreAutosyncSchema(database, 18);
    } finally { database.close(); }
    await external.restart();
    expect(await sourceState()).toMatchObject({ preparedOid: commit, pushState: 'legacy' });
    const requests = receiveRequests(git);
    expect(errorCode(await failParentCheck(() => sync('push')))).toBe('git_unavailable');
    expect(errorCode(await failBeforeGitLaunch(git.directory, () => sync('push')))).toBe('integration_network_unavailable');
    expect(receiveRequests(git)).toBe(requests);
    expect(await sourceState()).toMatchObject({ preparedOid: commit, pushState: 'legacy' });
    const allowPush = await rejectPush(bare);
    expect(errorCode(await sync('push'))).toBe('git_push_rejected');
    expect(await sourceState()).toMatchObject({ preparedOid: commit, pushState: 'legacy' });
    expect(await head()).toBe(git.head);
    expect(errorCode(await purge('system-pending'))).toBe(gitPublicationPending.code);
    await allowPush();
    if (delivery === 'acknowledged') expect(errorCode(await sync('push'))).toBe(gitPublicationPending.code);
    else {
      const releaseReplay = git.provider.interruptPush();
      try {
        expect(errorCode(await sync('push'))).toBe('integration_network_unavailable');
        expect(await head()).toBe(git.head);
        expect(await sourceState()).toMatchObject({ preparedOid: commit, pushState: 'overlapping' });
        await releaseReplay(true);
      } finally { await releaseReplay(false); }
    }
    expect(await head()).toBe(commit);
    expect(await sourceState()).toMatchObject({ preparedOid: commit, pushState: 'overlapping' });
    expect(errorCode(await purge('system-pending'))).toBe(gitPublicationPending.code);
  } finally { await complete(false); }
}));

it('allows Pull before the first send on a protected branch and rejects Push without preparing a commit', () => withSystem(async fixture => {
  const { git, sync, prepared } = fixture;
  git.provider.protectBranch();
  expect(result(await sync('pull'), gitInitialStateSchema)).toMatchObject({ sync: 'saved', expectedRemoteOid: git.head });
  expect(errorCode(await sync('push'))).toBe('git_branch_protected');
  expect(await prepared()).toBeNull();
  expect(receiveRequests(git)).toBe(0);
}));

async function waitForReceive(git: Awaited<ReturnType<typeof gitCreationFixture>>) {
  await vi.waitFor(() => expect(git.provider.traffic.some(call => call.accepted &&
    new URL(call.url).pathname.endsWith('/git-receive-pack'))).toBe(true), { timeout: 10_000 });
}

function bounded<T>(task: Promise<T>) {
  return Promise.race([task, delay(3_000, 'timed out', { ref: false })]);
}

it('rejects unauthorized Archive, Purge and unlink while the system push is paused', () => withSystem(async fixture => {
  const { external, git, sync, systemId, contentRevision, binding, app } = fixture;
  const { headers } = await external.session('designer');
  const { version } = result(await app.request(binding), gitSystemBindingSchema);
  const release = git.provider.pausePush();
  const pushing = sync('push');
  const requests: Promise<unknown>[] = [];
  try {
    await waitForReceive(git);
    const unauthorized = [
      external.op('design_archive_design_system', { systemId, expectedRevision: contentRevision }, headers),
      external.op('design_purge_design_system', { systemId, archiveId: 'system-forbidden' }, headers),
      external.raw(binding, { ...headers, ...matchVersion(version) }, 'DELETE', {}),
    ];
    requests.push(...unauthorized);
    await expect(bounded(Promise.all(unauthorized).then(responses => responses.map(response => response.status))))
      .resolves.toEqual([403, 403, 403]);
  } finally {
    release();
    await Promise.allSettled([pushing, ...requests]);
  }
  expect((await pushing).status).toBe(200);
}));

it('rejects excess lifecycle requests promptly and releases admission after the queue drains', () => withSystem(async fixture => {
  const { git, sync, archive, purge } = fixture;
  const release = git.provider.pausePush();
  const pushing = sync('push');
  const admitted: ReturnType<typeof archive>[] = [];
  try {
    await waitForReceive(git);
    for (let i = 0; i <= gitSystemLifecycleWaitLimit; i++) admitted.push(archive());
    const first = await bounded(Promise.race(admitted));
    expect(first).toMatchObject({ status: 429 });
    if (typeof first === 'string') throw new Error(first);
    expect(errorCode(first)).toBe('resource_limit');
  } finally {
    release();
    await Promise.allSettled([pushing, ...admitted]);
  }
  expect((await pushing).status).toBe(200);
  const responses = await Promise.all(admitted);
  expect(responses.filter(response => response.status === 429)).toHaveLength(1);
  expect(responses.filter(response => response.status === 404)).toHaveLength(gitSystemLifecycleWaitLimit - 1);
  const archived = responses.find(response => response.status === 200);
  expect(archived).toBeDefined();
  if (!archived) throw new Error('Archive was not admitted');
  const { archiveId } = result(archived, z.object({ archiveId: z.string() }));
  expect((await purge(archiveId)).status).toBe(200);
}));

it('rechecks the subject under the write fence after a queued archive loses its authorization', () => withSystem(async fixture => {
  const { external, git, sync } = fixture;
  const { headers } = await external.session('designer');
  const owned = await external.success('design_create_design_system', { name: 'Editable system' }, headers);
  const release = git.provider.pausePush();
  const pushing = sync('push');
  const reads = vi.spyOn(external.store, 'access');
  let archive: ReturnType<typeof external.op> | undefined;
  try {
    await waitForReceive(git);
    archive = external.op('design_archive_design_system', { systemId: owned.systemId, expectedRevision: owned.contentRevision }, headers);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledWith({ action: 'readSystem', systemId: owned.systemId }));
    await external.editor.accountPorts.writes.run(() => external.store.account({ action: 'disablePerson',
      userId: external.memberIds.designer, actorId: external.memberIds.admin, version: 1, now: Date.now() }));
  } finally {
    reads.mockRestore();
    release();
    await Promise.allSettled([pushing, archive]);
  }
  expect((await pushing).status).toBe(200);
  expect((await archive)?.status).toBe(401);
  expect(await external.store.access({ action: 'readSystem', systemId: owned.systemId })).toMatchObject({ archiveId: null });
}));
