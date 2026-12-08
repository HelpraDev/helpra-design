import { randomUUID } from 'node:crypto';
import { cp, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  absentGitBranch, externalIntegrationApi, gitImportPath, gitInitialSourceUrl, gitInitialStateSchema,
  gitProfileSchema, gitSystemBindingSchema, gitSystemBindingUrl,
} from '../../src/contracts/external-integrations.js';
import { manifestSchema } from '../../src/contracts/project.schemas.js';
import { openLocalGitStore } from '../../src/service/external/store.js';
import * as gitCommands from '../../src/project/git.js';
import { errorCode, result } from '../fixtures/external-account.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationHttp, importedProject, importedSystem } from '../fixtures/git-creation-http.js';
import { gitCreationFixture, importProfile, importRepository } from '../fixtures/git-creation.js';

const modes = ['local', 'external'] as const;
const emptyRepository = 'alpha/design-b';
const manifestResponse = importedProject.extend({ manifest: manifestSchema });
const source = (profileId: string, subdir: string, empty = false) => ({
  profileId, repositoryId: empty ? '20' : '10', repositoryPath: empty ? emptyRepository : importRepository, branch: 'main', subdir,
});

type App = Awaited<ReturnType<typeof gitCreationHttp>>;

function operation(app: App, name: string, input: object) {
  return app.request('/api/operations/' + name, 'POST', input);
}

async function registerSources(app: App, empty = false) {
  const { request } = app;
  const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
  const system = result(await request(gitImportPath, 'POST', { kind: 'system', name: 'Bound design system',
    source: source(profile.id, 'systems/ds', empty) }), importedSystem);
  return { profile, system };
}

it.each(modes)('publishes both sibling folders on the originally unborn branch in %s', async mode => {
  const git = await gitCreationFixture({ emptySecond: true });
  const app = await gitCreationHttp(git, mode);
  try {
    const { request } = app;
    const { profile, system } = await registerSources(app, true);
    const project = result(await request(gitImportPath, 'POST', { kind: 'project', name: 'Sibling project',
      source: source(profile.id, 'projects/app', true) }), importedProject);
    const directProject = result(await request(gitImportPath, 'POST', { kind: 'project', name: 'Other sibling',
      source: source(profile.id, 'projects/other', true) }), importedProject);
    const sync = await app.projectSync(project);
    const systemSource = gitInitialSourceUrl('system', system.systemId);
    expect(result(await request(systemSource), gitInitialStateSchema).expectedRemoteOid).toBe(absentGitBranch);
    expect((await sync.state())?.expectedRemoteOid).toBe(absentGitBranch);

    const systemPush = await request(systemSource, 'POST', { action: 'push' });
    expect(systemPush.status, systemPush.body).toBe(200);
    const firstCommit = result(systemPush, gitInitialStateSchema).lastCommitOid;
    const pull = await sync.action('pull');
    expect(pull.status, pull.body).toBe(200);
    expect((await sync.state())?.expectedRemoteOid).toBe(firstCommit);
    const push = await sync.action('push');
    expect(push.status, push.body).toBe(200);
    await vi.waitFor(async () => expect((await sync.state())?.sync).toBe('synced'), { timeout: 15_000 });
    const bare = path.join(git.provider.directory, emptyRepository + '.git');
    expect(await gitFixtureCommand(bare, 'rev-parse', 'main^')).toBe(firstCommit);
    expect(await gitFixtureCommand(bare, 'show', 'main:systems/ds/system.json')).toContain(system.systemId);
    expect(await gitFixtureCommand(bare, 'show', 'main:projects/app/design.manifest.json')).toContain('Sibling project');

    const directSync = await app.projectSync(directProject);
    expect((await directSync.state())?.expectedRemoteOid).toBe(absentGitBranch);
    const directPush = await directSync.action('push');
    expect(directPush.status, directPush.body).toBe(200);
    await vi.waitFor(async () => expect((await directSync.state())?.sync).toBe('synced'), { timeout: 15_000 });
    expect(await gitFixtureCommand(bare, 'show', 'main:projects/other/design.manifest.json')).toContain('Other sibling');
  } finally { try { await app.close(); } finally { await git.close(); } }
});

it.each(modes.flatMap(mode => ['projects/app/new.txt', 'projects'].map(file => ({ mode, file }))))(
  'rejects a new upstream file at $file in $mode rather than replacing it',
  async ({ mode, file }) => {
    const git = await gitCreationFixture({ emptySecond: true });
    const app = await gitCreationHttp(git, mode);
    try {
      const { request } = app;
      const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
      const project = result(await request(gitImportPath, 'POST', { kind: 'project', name: 'Conflicting project',
        source: source(profile.id, 'projects/app', true) }), importedProject);
      const sync = await app.projectSync(project);
      const upstream = await git.provider.advanceMain(20, file, 'Upstream source');
      for (const action of ['pull', 'push'] as const) {
        const response = await sync.action(action);
        expect(response.status, response.body).toBe(409);
        expect(errorCode(response)).toBe('git_non_fast_forward_conflict');
      }
      expect((await sync.state())?.expectedRemoteOid).toBe(absentGitBranch);
      const bare = path.join(git.provider.directory, emptyRepository + '.git');
      expect(await gitFixtureCommand(bare, 'rev-parse', 'main')).toBe(upstream);
    } finally { try { await app.close(); } finally { await git.close(); } }
  },
);

it.each(modes)('clears the unlinked repository from new manifests and keeps existing projects openable in %s', async mode => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, mode);
  try {
    const { profile, system } = await registerSources(app);
    const workspace = app.local?.workspace ?? app.external?.editor.workspace;
    if (!workspace) throw new Error('Missing workspace');
    const create = async (name: string) => result(await operation(app, 'design_create_project', {
      operationId: randomUUID(), name, designSystemId: system.systemId, template: 'starter',
    }), importedProject);
    const manifest = async (project: Awaited<ReturnType<typeof create>>) => {
      const copy = (await workspace.listWorkingCopies()).find(item => item.workingCopyId === project.workingCopyId);
      if (!copy) throw new Error('Missing registered project');
      return manifestSchema.parse(JSON.parse(await readFile(path.join(copy.rootPath, 'design.manifest.json'), 'utf8')) as unknown);
    };
    const before = await create('Existing linked project');
    const repo = new URL('/' + importRepository + '.git', profile.baseOrigin).href;
    expect((await manifest(before)).designSystemRef).toEqual({ systemId: system.systemId, repo });
    const bindingUrl = gitSystemBindingUrl(system.systemId);
    const binding = result(await app.request(bindingUrl), gitSystemBindingSchema);
    expect((await app.request(bindingUrl, 'DELETE', {}, binding.version)).status).toBe(200);
    expect((await app.request(externalIntegrationApi.profiles + '/' + profile.id, 'DELETE', {}, profile.version)).status).toBe(200);

    const after = await create('New linked project');
    expect((await manifest(after)).designSystemRef).toEqual({ systemId: system.systemId });
    expect((await manifest(before)).designSystemRef).toEqual({ systemId: system.systemId, repo });
    expect((await operation(app, 'design_get_context', { workingCopyId: before.workingCopyId, detail: 'summary' })).status).toBe(200);
  } finally { try { await app.close(); } finally { await git.close(); } }
});

it.each(['before clearing the registry', 'after clearing the registry'] as const)(
  'recovers an unlink interrupted %s',
  async phase => {
    const git = await gitCreationFixture();
    const app = await gitCreationHttp(git, 'external');
    try {
      const { external, request } = app;
      if (!external) throw new Error('Missing external fixture');
      const { profile, system } = await registerSources(app);
      const bindingUrl = gitSystemBindingUrl(system.systemId);
      const { version } = result(await request(bindingUrl), gitSystemBindingSchema);
      const workspace = external.editor.workspace;
      if (phase === 'before clearing the registry') {
        vi.spyOn(workspace, 'updateDesignSystem').mockRejectedValueOnce(new Error('Interrupted registry write'));
        expect((await request(bindingUrl, 'DELETE', {}, version)).status).toBe(503);
      } else {
        const registration = workspace.designSystemRegistration(system.systemId)?.identity;
        if (!registration) throw new Error('Missing design system registration');
        const pending = await external.store.integration({ action: 'prepareSystemGitUnlink', systemId: system.systemId, expectedVersion: version, registration });
        expect(pending?.systemId).toBe(system.systemId);
        const repo = new URL('/' + importRepository + '.git', profile.baseOrigin).href;
        await workspace.updateDesignSystem({ systemId: system.systemId, remote: null, expectedRemote: repo });
      }
      const remove = () => request(externalIntegrationApi.profiles + '/' + profile.id, 'DELETE', {}, profile.version);
      expect((await remove()).status).toBe(409);
      expect(await external.store.integration({ action: 'pendingSystemGitUnlinks' })).toMatchObject([{ systemId: system.systemId }]);
      await external.restart();
      expect((await request(bindingUrl)).status).toBe(200);
      expect(result(await request(bindingUrl), gitSystemBindingSchema.nullable())).toBeNull();
      expect((await remove()).status).toBe(200);
      expect(await external.editor.workspace.listDesignSystems()).toContainEqual(expect.objectContaining({ systemId: system.systemId, available: true }));
      const created = result(await operation(app, 'design_create_project', {
        operationId: randomUUID(), name: 'Project after recovery', designSystemId: system.systemId, template: 'starter',
      }), manifestResponse);
      expect(created.manifest.designSystemRef).toEqual({ systemId: system.systemId });
    } finally { try { await app.close(); } finally { await git.close(); } }
  },
);

it('serializes an external archive and purge with a first system push paused at the remote', async () => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, 'external');
  const release = git.provider.pausePush();
  try {
    const { external, headers, request } = app;
    if (!external) throw new Error('Missing external fixture');
    const { system } = await registerSources(app);
    const { systemId } = system;
    const { contentRevision } = await external.success('design_list_ds_docs', { systemId }, headers);
    const bare = path.join(git.provider.directory, importRepository + '.git');
    const endpoint = gitInitialSourceUrl('system', systemId);
    const pushing = request(endpoint, 'POST', { action: 'push' });
    const inFlight: Promise<unknown>[] = [pushing];
    try {
      await vi.waitFor(() => expect(git.provider.traffic.some(call => call.accepted &&
        new URL(call.url).pathname.endsWith('/git-receive-pack'))).toBe(true), { timeout: 10_000 });
      const authenticate = vi.spyOn(external.editor.accountPorts.subjects, 'authenticate');
      const lifecycle = external.success('design_archive_design_system', { systemId, expectedRevision: contentRevision }, headers)
        .then(archive => external.success('design_purge_design_system', { systemId, archiveId: archive.archiveId }, headers));
      inFlight.push(lifecycle);
      try {
        await vi.waitFor(() => expect(authenticate).toHaveBeenCalled(), { timeout: 3_000 });
        await expect(Promise.race([external.editor.accountPorts.writes.run(async () => 'available'),
          delay(2_000, 'blocked', { ref: false })])).resolves.toBe('available');
        await expect(Promise.race([lifecycle, delay(100, 'pending', { ref: false })])).resolves.toBe('pending');
        expect(await external.store.access({ action: 'readSystem', systemId })).toMatchObject({ archiveId: null });
        expect(await gitFixtureCommand(bare, 'rev-parse', 'main')).toBe(git.head);
      } finally { authenticate.mockRestore(); release(); }

      const response = await pushing;
      expect(response.status, response.body).toBe(200);
      const pushed = result(response, gitInitialStateSchema);
      expect(pushed.sync).toBe('synced');
      expect(await lifecycle).toMatchObject({ purged: true });
      expect(await external.store.access({ action: 'readSystem', systemId })).toMatchObject({ archiveId: expect.any(String) });
      expect(await external.store.integration({ action: 'readSystemGitBinding', systemId })).toBeNull();
      const again = await request(endpoint, 'POST', { action: 'push' });
      expect(again.status).toBe(404);
      expect(await gitFixtureCommand(bare, 'rev-parse', 'main')).toBe(pushed.lastCommitOid);
    } finally {
      release();
      await Promise.allSettled(inFlight);
    }
  } finally { try { await app.close(); } finally { await git.close(); } }
});

it.each(['recorded absence', 'unknown dependency'] as const)('unlinks an unavailable design system with %s under the lifecycle fence', async state => {
  const fixture = await gitCreationFixture();
  const app = await gitCreationHttp(fixture, 'external');
  try {
    const { external, request } = app;
    if (!external) throw new Error('Missing external fixture');
    const { system: { systemId } } = await registerSources(app);
    const root = external.editor.workspace.designSystemRoot(systemId);
    const binding = gitSystemBindingUrl(systemId);
    const { version } = result(await request(binding), gitSystemBindingSchema);
    if (state === 'unknown dependency') {
      await external.store.integration({ action: 'recordSystemUiDependency', systemId, required: null });
    }
    await rename(root, root + '-offline');
    await external.restart();
    const deleted = await request(binding, 'DELETE', {}, version);
    if (state === 'recorded absence') {
      expect(deleted.status, deleted.body).toBe(200);
      expect(result(await request(binding), gitSystemBindingSchema.nullable())).toBeNull();
    } else {
      expect(deleted.status, deleted.body).toBe(409);
      expect(errorCode(deleted)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
      expect(deleted.body).toContain('Restore the design system folder');
      expect(result(await request(binding), gitSystemBindingSchema)).toMatchObject({ version });
      await rename(root + '-offline', root);
      expect((await request(binding, 'DELETE', {}, version)).status).toBe(200);
    }
  } finally { await app.close(); await fixture.close(); }
}, 45_000);

it.each((['PUT root change', 'same-path re-registration'] as const).flatMap(action => [false, true].map(interrupted => ({ action, interrupted }))))(
  'preserves the binding after $action and restart with a missing root (interrupted unlink: $interrupted)', async ({ action, interrupted }) => {
  const git = await gitCreationFixture();
  let app = await gitCreationHttp(git, 'local');
  try {
    const { system: { systemId } } = await registerSources(app);
    const root = app.local?.workspace.designSystemRoot(systemId);
    if (!root) throw new Error('Missing local design system root');
    const binding = gitSystemBindingUrl(systemId);
    const { version } = result(await app.request(binding), gitSystemBindingSchema);
    const remote = (await app.local?.workspace.listDesignSystems())?.find(item => item.systemId === systemId)?.remote;
    expect(remote).toBeTruthy();
    if (interrupted && app.local) {
      const failure = vi.spyOn(app.local.workspace, 'updateDesignSystem').mockRejectedValueOnce(new Error('Interrupted after preparing unlink'));
      try {
        const deleted = await app.request(binding, 'DELETE', {}, version);
        expect(deleted.status, deleted.body).toBe(503);
        expect(failure).toHaveBeenCalledOnce();
      } finally { failure.mockRestore(); }
    }
    const replacement = action === 'PUT root change' ? path.join(git.directory, 'replacement') : root;
    if (replacement !== root) await cp(root, replacement, { recursive: true });
    const descriptor = path.join(replacement, 'system.json');
    const original = JSON.parse(await readFile(descriptor, 'utf8'));
    await writeFile(descriptor, JSON.stringify({ ...original, uiLibrary: {
      kind: 'in_same_repo', sourceId: 'helpra-ui', packageName: '@helpra/ui', subdir: 'ui', required: true,
    } }));
    const moved = action === 'PUT root change'
      ? await app.request('/api/design-systems/' + systemId, 'PUT', { rootPath: replacement })
      : await app.request('/api/design-systems', 'POST', { rootPath: replacement, remote });
    expect(moved.status, moved.body).toBe(200);
    expect(app.local?.workspace.designSystemRoot(systemId)).toBe(replacement);
    await rename(replacement, replacement + '-offline');
    await app.close();
    app = await gitCreationHttp(git, 'local');

    expect(result(await app.request(binding), gitSystemBindingSchema)).toMatchObject({ version });
    expect((await app.local?.workspace.listDesignSystems())?.find(item => item.systemId === systemId)?.remote).toBe(remote);
    if (!app.local) throw new Error('Missing restarted local editor fixture');

    const detach = () => app.request(binding, 'DELETE', {}, version);
    const unavailable = await detach();
    expect(unavailable.status, unavailable.body).toBe(409);
    expect(errorCode(unavailable)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
    expect(unavailable.body).toContain('Restore the design system folder');
    expect(result(await app.request(binding), gitSystemBindingSchema)).toMatchObject({ version });
    await rename(replacement + '-offline', replacement);
    const required = await detach();
    expect(required.status, required.body).toBe(409);
    expect(errorCode(required)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
    const { workspaceRoot } = app.local.workspace;
    await app.close();
    const store = await openLocalGitStore(workspaceRoot);
    try { expect(await store.integration({ action: 'pendingSystemGitUnlinks' })).toEqual([]); }
    finally { await store.close(); }
  } finally { await app.close(); await git.close(); }
}, 45_000);

it('cancels the pending unlink when the original root now requires the Git library', async () => {
  const git = await gitCreationFixture();
  let app = await gitCreationHttp(git, 'local');
  try {
    const { system: { systemId } } = await registerSources(app);
    const workspace = app.local?.workspace;
    if (!workspace) throw new Error('Missing local editor fixture');
    const root = workspace.designSystemRoot(systemId);
    const binding = gitSystemBindingUrl(systemId);
    const original = result(await app.request(binding), gitSystemBindingSchema);
    const fault = vi.spyOn(workspace, 'updateDesignSystem').mockRejectedValueOnce(new Error('Interrupted unlink'));
    try { expect((await app.request(binding, 'DELETE', {}, original.version)).status).toBe(503); }
    finally { fault.mockRestore(); }
    const descriptor = path.join(root, 'system.json');
    const content = JSON.parse(await readFile(descriptor, 'utf8'));
    await writeFile(descriptor, JSON.stringify({ ...content, uiLibrary: {
      kind: 'in_same_repo', sourceId: 'helpra-ui', packageName: '@helpra/ui', subdir: 'ui', required: true,
    } }));
    await app.close();
    app = await gitCreationHttp(git, 'local');
    expect(result(await app.request(binding), gitSystemBindingSchema)).toEqual(original);

    await rename(root, root + '-offline');
    const unavailable = await app.request(binding, 'DELETE', {}, original.version);
    expect(unavailable.status, unavailable.body).toBe(409);
    expect(errorCode(unavailable)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
    expect(result(await app.request(binding), gitSystemBindingSchema)).toEqual(original);
  } finally { await app.close(); await git.close(); }
}, 45_000);

it('updates an independent registered root while another design system is cloning', async () => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, 'local');
  const clone = gitCommands.cloneRepository;
  let finishClone = () => {};
  const paused = new Promise<void>(resolve => { finishClone = resolve; });
  let started = false;
  const slow = vi.spyOn(gitCommands, 'cloneRepository').mockImplementationOnce(async (...args) => {
    started = true;
    await paused;
    return clone(...args);
  });
  let running: ReturnType<typeof app.request> | undefined;
  try {
    const { system: { systemId } } = await registerSources(app);
    const root = app.local?.workspace.designSystemRoot(systemId);
    if (!root) throw new Error('Missing independent design system root');
    const replacement = path.join(git.directory, 'repointed');
    await cp(root, replacement, { recursive: true });
    const repository = path.join(git.provider.directory, importRepository + '.git');
    let finished = false;
    running = app.request('/api/design-systems/clone', 'POST', { repository,
      destination: path.join(git.directory, 'checkout'), designSubdir: 'designs/system' }).then(response => {
      finished = true;
      return response;
    });
    await expect.poll(() => started).toBe(true);
    const update = await Promise.race([
      app.request('/api/design-systems/' + systemId, 'PUT', { rootPath: replacement }),
      delay(2000).then(() => { throw new Error('Updating the root waited for the network clone'); }),
    ]);
    expect(update.status, update.body).toBe(200);
    expect(finished).toBe(false);
    expect(app.local?.workspace.designSystemRoot(systemId)).toBe(replacement);
    finishClone();
    expect((await running).status).toBe(200);
  } finally {
    finishClone();
    await running?.catch(() => undefined);
    slow.mockRestore();
    await app.close();
    await git.close();
  }
}, 45_000);
