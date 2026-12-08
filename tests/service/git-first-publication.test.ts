import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { absentGitBranch, externalIntegrationApi, gitBranchPageSchema, gitImportPath, gitInitialSourceUrl,
  gitInitialStateSchema, gitProfileSchema, gitSystemBindingSchema, gitSystemBindingUrl } from '../../src/contracts/external-integrations.js';
import { errorCode, result } from '../fixtures/external-account.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationHttp, importedProject, importedSystem } from '../fixtures/git-creation-http.js';
import { gitCreationFixture, importProfile, importRepository } from '../fixtures/git-creation.js';

const modes = ['local', 'external'] as const;
const source = (profileId: string, subdir: string) => ({
  profileId, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir,
});

it.each(modes)('advances first publications only over unchanged folders in %s', async mode => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, mode);
  try {
    const { request } = app;
    const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const system = result(await request(gitImportPath, 'POST', { kind: 'system', name: 'New design system',
      source: source(profile.id, 'systems/design') }), importedSystem);
    const project = result(await request(gitImportPath, 'POST', { kind: 'project', name: 'New project',
      source: source(profile.id, 'projects/editor') }), importedProject);
    const conflict = result(await request(gitImportPath, 'POST', { kind: 'project', name: 'Conflicting project',
      source: source(profile.id, 'projects/conflict') }), importedProject);
    const blockedSystem = result(await request(gitImportPath, 'POST', { kind: 'system', name: 'Conflicting system',
      source: source(profile.id, 'systems/conflict') }), importedSystem);

    const pushedSystem = result(await request(gitInitialSourceUrl('system', system.systemId), 'POST', { action: 'push' }), gitInitialStateSchema);
    expect(pushedSystem.sync).toBe('synced');
    const sync = await app.projectSync(project);
    expect((await sync.state())?.expectedRemoteOid).toBe(git.head);
    const pulled = await sync.action('pull');
    expect(pulled.status, pulled.body).toBe(200);
    const rebased = pushedSystem.lastCommitOid;
    expect((await sync.state())?.expectedRemoteOid).toBe(rebased);
    // A second upstream write also tests direct Push from a stale base.
    const advanced = await git.provider.advanceMain(10, 'notes/unrelated.md', 'Unrelated change');
    const pushed = await sync.action('push');
    expect(pushed.status, pushed.body).toBe(200);
    await vi.waitFor(async () => expect((await sync.state())?.sync).toBe('synced'), { timeout: 15_000 });
    const bare = path.join(git.provider.directory, importRepository + '.git');
    expect(await gitFixtureCommand(bare, 'rev-parse', 'main^')).toBe(advanced);
    expect(await gitFixtureCommand(bare, 'show', 'main:notes/unrelated.md')).toBe('Unrelated change');
    expect(await gitFixtureCommand(bare, 'show', 'main:systems/design/system.json')).toContain(system.systemId);
    expect(await gitFixtureCommand(bare, 'show', 'main:projects/editor/design.manifest.json')).toContain('New project');

    await git.provider.advanceMain(10, 'projects/conflict/README.md', 'Upstream project file');
    const overlap = await git.provider.advanceMain(10, 'systems/conflict', 'Upstream file at the directory path');
    const conflictSync = await app.projectSync(conflict);
    const conflictSystem = gitInitialSourceUrl('system', blockedSystem.systemId);
    for (const action of ['pull', 'push'] as const) {
      const projectResult = await conflictSync.action(action);
      expect(projectResult.status).toBe(409);
      expect(errorCode(projectResult)).toBe('git_non_fast_forward_conflict');
      const systemResult = await request(conflictSystem, 'POST', { action });
      expect(systemResult.status).toBe(409);
      expect(errorCode(systemResult)).toBe('git_non_fast_forward_conflict');
    }
    expect(await gitFixtureCommand(bare, 'rev-parse', 'main')).toBe(overlap);
    expect((await conflictSync.state())?.expectedRemoteOid).toBe(git.head);
  } finally { try { await app.close(); } finally { await git.close(); } }
});

it.each(modes)('replays project and system imports and detaches an active system with version checks in %s', async mode => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, mode);
  try {
    const { request, external, local } = app;
    const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const projectProfile = result(await request(externalIntegrationApi.profiles, 'POST', { ...importProfile, label: 'Project team' }), gitProfileSchema);
    const systemInput = { kind: 'system', requestId: randomUUID(), name: 'Active design system', source: source(profile.id, 'systems/idempotent') };
    const system = result(await request(gitImportPath, 'POST', systemInput), importedSystem);
    const projectInput = { kind: 'project', requestId: randomUUID(), name: 'Attached project', designSystemId: system.systemId,
      source: source(projectProfile.id, 'projects/idempotent') };
    const project = result(await request(gitImportPath, 'POST', projectInput), importedProject);
    const readsBefore = git.provider.traffic.length;
    expect(result(await request(gitImportPath, 'POST', systemInput), importedSystem)).toEqual(system);
    expect(result(await request(gitImportPath, 'POST', projectInput), importedProject)).toEqual(project);
    expect(git.provider.traffic).toHaveLength(readsBefore);
    for (const input of [systemInput, projectInput]) {
      const conflict = await request(gitImportPath, 'POST', { ...input, name: 'Different input' });
      expect(conflict.status).toBe(409);
      expect(errorCode(conflict)).toBe('operation_conflict');
    }

    const endpoint = gitSystemBindingUrl(system.systemId);
    const binding = result(await request(endpoint), gitSystemBindingSchema);
    expect(binding.source.profileId).toBe(profile.id);
    if (external) {
      const designer = await external.session('designer');
      expect((await external.raw(endpoint, { ...designer.headers, 'If-Match': '"1"' }, 'DELETE', {})).status).toBe(403);
      expect((await request(endpoint, 'DELETE', {}, binding.version, { 'X-CSRF-Token': undefined })).status).toBe(403);
      expect((await external.raw(endpoint, app.headers, 'DELETE', {}, true)).status).toBeGreaterThanOrEqual(400);
    } else if (local) {
      expect((await request(endpoint, 'DELETE', {}, binding.version, { Origin: local.previewOrigin })).status).toBe(403);
      expect((await request(endpoint, 'DELETE', {}, binding.version, { Authorization: 'Bearer ' + local.agentToken })).status).toBe(403);
    }
    const profileUrl = externalIntegrationApi.profiles + '/' + profile.id;
    expect((await request(profileUrl, 'DELETE', {}, profile.version)).status).toBe(409);
    expect((await request(endpoint, 'DELETE', {}, binding.version + 1)).status).toBe(409);
    expect((await request(endpoint, 'DELETE', {}, binding.version)).status).toBe(200);
    expect(result(await request(endpoint), gitSystemBindingSchema.nullable())).toBeNull();
    expect((await request(profileUrl, 'DELETE', {}, profile.version)).status).toBe(200);
    expect(result(await request(gitImportPath, 'POST', systemInput), importedSystem)).toEqual(system);
    expect(result(await request(gitImportPath, 'POST', projectInput), importedProject).manifest.designSystemRef?.systemId).toBe(system.systemId);
  } finally { try { await app.close(); } finally { await git.close(); } }
});

it.each([
  { mode: 'local', kind: 'project' }, { mode: 'local', kind: 'system' },
  { mode: 'external', kind: 'project' }, { mode: 'external', kind: 'system' },
] as const)('publishes the first commit of an empty repository for $kind in $mode', async ({ mode, kind }) => {
  const git = await gitCreationFixture({ emptySecond: true });
  const app = await gitCreationHttp(git, mode);
  try {
    const { request } = app;
    const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const selection = { ...source(profile.id, ''), repositoryId: '20', repositoryPath: 'alpha/design-b' };
    const query = new URLSearchParams({ repositoryId: selection.repositoryId, repositoryPath: selection.repositoryPath });
    const page = result(await request(externalIntegrationApi.profiles + '/' + profile.id + '/branches?' + query), gitBranchPageSchema);
    expect(page).toEqual({ items: [], nextPage: null, emptyBranch: 'main' });
    const created = await request(gitImportPath, 'POST', { kind, name: 'First snapshot', source: selection });
    expect(created.status, created.body).toBe(201);
    const sync = kind === 'project' ? await app.projectSync(result(created, importedProject)) : (() => {
      const endpoint = gitInitialSourceUrl('system', result(created, importedSystem).systemId);
      return { state: async () => result(await request(endpoint), gitInitialStateSchema),
        action: (action: 'pull' | 'push') => request(endpoint, 'POST', { action }) };
    })();
    expect(await sync.state()).toMatchObject({ sync: 'saved', expectedRemoteOid: absentGitBranch, lastCommitOid: null });
    const pull = await sync.action('pull');
    expect(pull.status, pull.body).toBe(200);
    const push = await sync.action('push');
    expect(push.status, push.body).toBe(200);
    await vi.waitFor(async () => expect((await sync.state())?.sync).toBe('synced'), { timeout: 15_000 });
    const bare = path.join(git.provider.directory, 'alpha/design-b.git');
    expect(await gitFixtureCommand(bare, 'rev-list', '--count', 'main')).toBe('1');
    expect(await gitFixtureCommand(bare, 'show', 'main:' + (kind === 'project' ? 'design.manifest.json' : 'system.json'))).toContain('First snapshot');
  } finally { try { await app.close(); } finally { await git.close(); } }
});

it.each(['pull', 'push'] as const)('lets a paused import and the first system %s finish without holding the write fence', async action => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, 'external');
  try {
    const { request, external } = app;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const system = result(await request(gitImportPath, 'POST', { kind: 'system', name: 'New system',
      source: source(profile.id, 'systems/new') }), importedSystem);
    const gate = git.provider.pauseFetch();
    const importing = request(gitImportPath, 'POST', { kind: 'project', name: 'Concurrent project', source: source(profile.id, 'projects/new') });
    try {
      await gate.started;
      const authenticate = vi.spyOn(external.editor.accountPorts.subjects, 'authenticate');
      const syncing = request(gitInitialSourceUrl('system', system.systemId), 'POST', { action });
      try {
        await vi.waitFor(() => expect(authenticate).toHaveBeenCalled(), { timeout: 3_000 });
        await expect(Promise.race([external.editor.accountPorts.writes.run(async () => true),
          delay(2_000, false, { ref: false })])).resolves.toBe(true);
      } finally { authenticate.mockRestore(); gate.release(); }
      const [created, synced] = await Promise.all([importing, syncing]);
      expect(created.status, created.body).toBe(201);
      expect(synced.status, synced.body).toBe(200);
    } finally { gate.release(); }
  } finally { try { await app.close(); } finally { await git.close(); } }
});

it('reconciles an initial snapshot after another writer wins its push lease outside the bound folder', async () => {
  const git = await gitCreationFixture();
  const app = await gitCreationHttp(git, 'external');
  const release = git.provider.pausePush();
  try {
    const profile = result(await app.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const project = result(await app.request(gitImportPath, 'POST', { kind: 'project', name: 'Concurrent publication',
      source: source(profile.id, 'projects/first') }), importedProject);
    const sync = await app.projectSync(project);
    const push = await sync.action('push');
    expect(push.status, push.body).toBe(200);
    await vi.waitFor(() => expect(git.provider.traffic.some(call => call.accepted && new URL(call.url).pathname.endsWith('/git-receive-pack')))
      .toBe(true), { timeout: 10_000 });
    const advanced = await git.provider.advanceMain(10, 'another-folder/README.md', 'Concurrent source');
    release();
    await vi.waitFor(async () => expect(await sync.state()).toMatchObject({
      sync: 'blocked', errorCode: 'git_non_fast_forward_conflict',
    }), { timeout: 10_000 });
    const recovery = await sync.action('pull');
    expect(recovery.status, recovery.body).toBe(200);
    await vi.waitFor(async () => expect((await sync.state())?.sync).toBe('synced'), { timeout: 10_000 });
    const bare = path.join(git.provider.directory, importRepository + '.git');
    expect(await gitFixtureCommand(bare, 'rev-parse', 'main^')).toBe(advanced);
    expect(await gitFixtureCommand(bare, 'show', 'main:projects/first/design.manifest.json')).toContain('Concurrent publication');
  } finally {
    release();
    try { await app.close(); } finally { await git.close(); }
  }
});
