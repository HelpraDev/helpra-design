import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { expect, it, vi } from 'vitest';
import { externalIntegrationApi, gitProfileSchema, pendingGitPublicationSchema } from '../../src/contracts/external-integrations.js';
import { systemsPath, uiLibraryPath } from '../../src/contracts/system-ui-library.js';
import { beginImport, GitImportStage } from '../../src/service/external/integrations/import-journal.js';
import { seedProfileSchema } from '../../src/service/external/git/seed-reservation-schema.js';
import { RemoteRef } from '../../src/service/external/git/remote-ref.js';
import { result } from '../fixtures/external-account.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationFixture, importProfile, importRepository, importSystemId } from '../fixtures/git-creation.js';
import { gitCreationHttp, importedSystem } from '../fixtures/git-creation-http.js';

const publications = externalIntegrationApi.publications;
const pendingSchema = z.array(pendingGitPublicationSchema);

const uiSource = (profileId: string) => ({
  mode: 'git_ui_package', profileId, repositoryId: '20', repositoryPath: 'alpha/design-b', branch: 'main',
  expectedRemoteOid: null, initializeIfEmpty: true,
});

it.each(['staging', 'published'] as const)('resumes abandon cleanup for a %s Git import after the original repository disappears', async phase => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const store = external.store;
    const integrate = store.integration.bind(store);
    const push = RemoteRef.prototype.push;
    const fault = phase === 'staging' ? vi.spyOn(RemoteRef.prototype, 'push').mockImplementationOnce(async function (this: RemoteRef, ...args) {
      await push.apply(this, args);
      throw new Error('Push succeeded before connection failed');
    }) : vi.spyOn(store, 'integration').mockImplementation((input, ...args) => {
      if (input.action === 'registerGitSystem') throw new Error('Stopped after moving the local root');
      return integrate(input, ...args);
    });
    try {
      const attempt = await http.request(systemsPath, 'POST', { name: 'Abandonable import', source: {
        profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir: 'designs/system',
      }, uiLibrary: uiSource(profile.id) });
      expect(attempt.status, attempt.body).toBeGreaterThanOrEqual(500);
    } finally { fault.mockRestore(); }

    expect((await external.raw(publications, (await external.session('designer')).headers)).status).toBe(403);
    const pending = async () => result(await http.request(publications), pendingSchema);
    const [publication] = await pending();
    expect(publication).toMatchObject({ target: 'import', systemId: importSystemId, phase: 'push_started',
      destination: { repositoryId: '20', repositoryPath: 'alpha/design-b', branch: 'main' } });
    if (!publication) throw new Error('Missing pending import');
    const { oid, systemId, target } = publication;
    const workspace = external.editor.workspace;
    const root = path.join(workspace.workspaceRoot, 'systems');
    const descriptor = path.join(root, systemId, 'system.json');
    const files = phase === 'published' ? await readFile(descriptor, 'utf8') : undefined;
    const stage = (await readdir(root)).find(name => name.startsWith('.git-import-'));
    if (!stage) throw new Error('Missing Git staging journal');
    const owner = stage.slice('.git-import-'.length);
    const marker = path.join(root, '.reservations', systemId);
    const remote = path.join(fixture.provider.directory, 'alpha/design-b.git');
    expect(await gitFixtureCommand(remote, 'rev-parse', 'main')).toBe(oid);
    await gitFixtureCommand(remote, 'update-ref', '-d', 'refs/heads/main');
    fixture.provider.hideRepository(10);
    const decide = () => http.request(publications, 'POST', { action: 'abandon', systemId, oid, target, expectedHead: null });

    const beforeRelease = vi.spyOn(store, 'integration').mockImplementation(async (input, ...args) => {
      if (input.action === 'releaseSystem' && input.owner === owner) {
        await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
        throw new Error('Stopped before clearing SQLite reservation');
      }
      return integrate(input, ...args);
    });
    try { expect((await decide()).status).toBeGreaterThanOrEqual(500); }
    finally { beforeRelease.mockRestore(); }
    expect(await pending()).toMatchObject([{ phase: 'abandoning' }]);

    const beforeUnpin = vi.spyOn(store, 'integration').mockImplementation((input, ...args) => {
      if (input.action === 'unpinSeed' && input.key === owner) throw new Error('Stopped before unpin');
      return integrate(input, ...args);
    });
    try { expect((await decide()).status).toBeGreaterThanOrEqual(500); }
    finally { beforeUnpin.mockRestore(); }
    expect(await store.integration({ action: 'readSeedPin', key: owner })).toMatchObject({ oid });

    const beforeDelete = vi.spyOn(GitImportStage.prototype, 'clear').mockRejectedValueOnce(new Error('Stopped before deleting the journal'));
    try { expect((await decide()).status).toBeGreaterThanOrEqual(500); }
    finally { beforeDelete.mockRestore(); }
    expect(await store.integration({ action: 'readSeedPin', key: owner })).toBeNull();
    expect(await pending()).toMatchObject([{ phase: 'abandoning' }]);

    await external.restart();
    expect(await pending()).toEqual([]);
    expect((await decide()).status).toBe(200);
    expect((await readdir(root)).includes(stage)).toBe(false);
    if (files) expect(await readFile(descriptor, 'utf8')).toBe(files);
    expect(await external.store.integration({ action: 'readSystemGitBinding', systemId })).toBeNull();
    expect((await external.editor.workspace.listDesignSystems()).some(item => item.systemId === systemId)).toBe(false);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('accepts a valid receipt over 32 KiB and isolates a corrupt receipt at startup', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const themes = Array.from({ length: 64 }, (_, index) => ({
      id: 'theme-' + index, label: 'Theme' + String.fromCharCode(1).repeat(110) + index, colorScheme: index % 2 ? 'dark' : 'light',
    }));
    const input = { name: 'Many themes', slug: 'many-themes', themes, uiLibrary: uiSource(profile.id) };
    expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(32 * 1024);
    const push = RemoteRef.prototype.push;
    const fault = vi.spyOn(RemoteRef.prototype, 'push').mockImplementationOnce(async function (this: RemoteRef, ...args) {
      await push.apply(this, args);
      throw new Error('Lost answer after publishing all themes');
    });
    try {
      const interrupted = await http.request(systemsPath, 'POST', input);
      expect(interrupted.status, interrupted.body).toBeGreaterThanOrEqual(500);
      expect(fault).toHaveBeenCalledOnce();
    } finally { fault.mockRestore(); }
    const directory = path.join(external.editor.workspace.stateDir, 'git-ui-publications');
    const file = (await readdir(directory)).find(name => name.endsWith('.json'));
    if (!file) throw new Error('Missing recorded publication');
    expect(Buffer.byteLength(await readFile(path.join(directory, file)))).toBeGreaterThan(32 * 1024);
    const [pending] = result(await http.request(publications), pendingSchema);
    expect(pending).toMatchObject({ target: 'ui', systemId: input.slug, phase: 'push_started' });
    await writeFile(path.join(directory, '0'.repeat(64) + '.json'), '{incomplete', { mode: 0o600 });
    await writeFile(path.join(directory, '1'.repeat(64) + '.json'), Buffer.alloc(257 * 1024), { mode: 0o600 });

    await external.restart();
    const replay = await http.request(systemsPath, 'POST', input);
    expect(replay.status, replay.body).toBe(201);
    expect(result(replay, importedSystem).systemId).toBe(input.slug);
    expect((await http.request(uiLibraryPath(input.slug))).status).toBe(200);
    expect(result(await http.request(publications), pendingSchema)).toEqual([]);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('starts the control origin and recovers other stages while preserving a corrupt Git import', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    await external.editor.git.uiLibraries();
    const workspace = external.editor.workspace.workspaceRoot;
    const broken = await beginImport(workspace, 'system', randomUUID());
    const healthy = await beginImport(workspace, 'system', randomUUID());
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const systemId = 'unreadable-import';
    const destination = { profileId: profile.id, repositoryId: '20', repositoryPath: 'alpha/design-b', branch: 'main', subdir: '' };
    const marker = path.join(workspace, 'systems', '.reservations', systemId);
    const { holdSystemReservation } = await import('../../src/project/design-system-reservations.js');
    await holdSystemReservation(workspace, systemId, broken.id);
    expect(await external.store.integration({ action: 'reserveSystem', systemId, owner: broken.id, destination: 'fixture' })).toBe(true);
    expect(await external.store.integration({ action: 'pinSeed', key: broken.id, profiles: [seedProfileSchema.parse(profile)], destination,
      oid: 'a'.repeat(40), sameRepo: false })).toBe(true);
    const publish = path.join(broken.directory, 'publish.json');
    const damaged = '{"publication":';
    await writeFile(publish, damaged, { mode: 0o600 });
    await writeFile(path.join(broken.directory, 'seed.pack'), 'pending seed', { mode: 0o600 });

    await external.restart();
    expect((await http.request('/api/auth/session')).status).toBe(200);
    expect(result(await http.request(publications), pendingSchema)).toEqual([]);
    expect(await readFile(publish, 'utf8')).toBe(damaged);
    expect(await readFile(path.join(broken.directory, 'seed.pack'), 'utf8')).toBe('pending seed');
    expect(await readFile(marker, 'utf8')).toBe(broken.id);
    expect(await external.store.integration({ action: 'checkSystemReservation', systemId, owner: broken.id, destination: 'fixture' })).toBe(true);
    expect(await external.store.integration({ action: 'readSeedPin', key: broken.id })).toMatchObject({ oid: 'a'.repeat(40) });
    await expect(readdir(healthy.directory)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await http.close(); await fixture.close(); }
}, 45_000);
