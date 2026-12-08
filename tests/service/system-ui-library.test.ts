import { cp, mkdir, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { externalIntegrationApi, gitAutoSyncViewSchema, gitImportPath, gitProfileSchema, gitSystemBindingSchema, gitSystemBindingUrl, uiLibraryViewSchema } from '../../src/contracts/external-integrations.js';
import { inspectSystemSourceResponseSchema, uiLibraryInspectionSchema, systemsPath, uiLibraryPath } from '../../src/contracts/system-ui-library.js';
import { readDesignSystem } from '../../src/project/design-system-transaction.js';
import { SystemUiLibraries } from '../../src/service/external/git/ui-library.js';
import { openLocalGitStore } from '../../src/service/external/store.js';
import { uiPackageSeed } from '../../src/service/external/git/ui-package-seed.js';
import { errorCode, result } from '../fixtures/external-account.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationFixture, importProfile, importRepository, importSystemId } from '../fixtures/git-creation.js';
import { gitCreationHttp, importedProject, importedSystem } from '../fixtures/git-creation-http.js';

let git: Awaited<ReturnType<typeof gitCreationFixture>>;
beforeAll(async () => { git = await gitCreationFixture({ emptySecond: true }); });
afterAll(async () => { await git.close(); });
const source = (profileId: string, subdir = 'designs/system') => ({
  profileId, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir,
});
const separateRepo = (profileId: string) => ({
  ...source(profileId, ''), repositoryId: '20', repositoryPath: 'alpha/design-b', mode: 'git_ui_package' as const,
});
const bare = () => path.join(git.provider.directory, importRepository + '.git');
const packageSource = { kind: 'in_same_repo', sourceId: 'helpra-ui', packageName: '@helpra/ui', subdir: 'ui', required: true };
const save = uiLibraryViewSchema.loose();

async function checkedAutoSync(app: Awaited<ReturnType<typeof gitCreationHttp>>, endpoint: string, expectedVersion: number | undefined) {
  if (expectedVersion === undefined) throw new Error('Missing Git binding version');
  const run = async () => {
    const response = await app.request(endpoint, 'POST', { expectedVersion });
    expect(response.status, response.body).toBe(200);
    return result(response, gitAutoSyncViewSchema);
  };
  let view = await run();
  if (view.outcome === 'busy') await expect.poll(async () => {
    view = await run();
    return view.outcome;
  }, { timeout: 12_000 }).toBe('checked');
  return view;
}

it('initializes a standalone UI Git repository, reads source, serves granted dist and keeps the cached snapshot', async () => {
  const http = await gitCreationHttp(git, 'external');
  try {
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const firstDestination = { ...separateRepo(profile.id), initializeIfEmpty: true, expectedRemoteOid: null };
    const missingOid = await http.request(systemsPath, 'POST', { name: 'Library system', source: source(profile.id),
      uiLibrary: separateRepo(profile.id) });
    expect(missingOid.status).toBe(400);
    const stale = await http.request(systemsPath, 'POST', { name: 'Library system', source: source(profile.id),
      uiLibrary: { ...firstDestination, expectedRemoteOid: 'a'.repeat(40) } });
    expect(stale.status).toBe(409);
    expect(errorCode(stale)).toBe('git_baseline_conflict');
    const first = await http.request(systemsPath, 'POST', { name: 'Library system', source: source(profile.id),
      uiLibrary: firstDestination });
    expect(first.status, first.body).toBe(201);
    const system = result(first, importedSystem);
    const endpoint = uiLibraryPath(system.systemId);
    const initial = result(await http.request(endpoint), uiLibraryViewSchema);
    expect(initial).toMatchObject({ mode: 'git_ui_package', packageName: '@helpra/ui', distAvailable: false, required: false });
    const missingAttachOid = await http.request(endpoint, 'PUT', { ...separateRepo(profile.id), expectedVersion: initial.version });
    expect(missingAttachOid.status).toBe(400);
    const staleAttach = await http.request(endpoint, 'PUT', { ...separateRepo(profile.id), expectedVersion: initial.version, expectedRemoteOid: null });
    expect(staleAttach.status).toBe(409);
    expect(errorCode(staleAttach)).toBe('git_baseline_conflict');
    const workspace = http.external?.editor.workspace;
    if (!workspace) throw new Error('Missing external workspace');
    expect(await workspace.sharedPackages.capture('helpra-ui', system.systemId)).toMatchObject({ packageName: '@helpra/ui' });
    expect(await workspace?.sharedPackages.capture('helpra-ui', 'another-system')).toBeUndefined();
    const seeded = JSON.parse(await gitFixtureCommand(path.join(git.provider.directory, 'alpha/design-b.git'), 'show', 'main:package.json'));
    await git.provider.advanceMain(20, 'package.json', JSON.stringify({ ...seeded, scripts: { postinstall: 'exit 42' } }));
    await git.provider.advanceMain(20, 'dist/index.mjs', 'export const marker = "preview-fixture";');
    const packages = workspace.sharedPackages;
    const install = packages.reloadSource.bind(packages);
    const before = await packages.capture('helpra-ui', system.systemId);
    const activate = vi.spyOn(packages, 'reloadSource').mockImplementation((sourceId, systemId, registration) => {
      if (registration) throw new Error('Activation interrupted');
      install(sourceId, systemId, registration);
    });
    try {
      await expect.poll(async () => result(await http.request(endpoint + '/sync', 'POST', {
        expectedVersion: initial.syncStatus?.version,
      }), save).syncStatus?.status, { timeout: 12_000 }).toBe('error');
      expect(await packages.capture('helpra-ui', system.systemId)).toEqual(before);
    } finally { activate.mockRestore(); }
    const refresh = await http.request(endpoint + '/sync', 'POST', { expectedVersion: initial.syncStatus?.version });
    expect(result(refresh, save).syncStatus).toMatchObject({ status: 'synced' });
    const view = result(await http.request(endpoint + '?scope=system'), uiLibraryViewSchema);
    expect(view.distAvailable).toBe(true);
    expect(view.previewBase).toBeTruthy();
    if (!http.external || !view.previewBase) throw new Error('Missing external preview fixture');
    const raw = new URL(view.previewBase + 'index.mjs').pathname;
    const asset = await http.external.raw(raw, {}, 'GET', undefined, true);
    expect(asset.status, asset.body).toBe(200);
    expect(asset.headers['x-content-type-options']).toBe('nosniff');
    expect(asset.headers['cache-control']).toBe('private, no-store');
    const head = await http.external.raw(raw, {}, 'HEAD', undefined, true);
    expect(head.status).toBe(200);
    expect(head.headers['cache-control']).toBe('private, no-store');
    expect(head.headers['content-type']).toBe(asset.headers['content-type']);
    expect(head.headers['x-content-type-options']).toBe('nosniff');
    expect(head.body).toBe('');
    expect(asset.body).toContain('preview-fixture');
    const library = await http.external.editor.git.uiLibraries();
    const oid = await library.currentAssetOid(system.systemId);
    const location = oid && library.asset('helpra-ui', oid, system.systemId);
    if (!location) throw new Error('Missing UI snapshot');
    const privateAsset = path.join(git.directory, 'private.mjs');
    await writeFile(privateAsset, 'export const marker = "private-fixture";');
    await symlink(privateAsset, path.join(location.root, 'dist', 'private.mjs'));
    expect((await http.external.raw(new URL('private.mjs', view.previewBase).pathname, {}, 'GET', undefined, true)).status).toBe(404);
    expect((await http.external.raw(new URL('package.json', view.previewBase).pathname, {}, 'GET', undefined, true)).status).toBe(404);
    expect((await http.external.raw(raw.replace(/^\/p\/[^/]+/u, ''), {}, 'GET', undefined, true)).status).toBe(404);
    const denied = await http.request(endpoint, 'PUT', { expectedVersion: view.version, mode: 'local' });
    expect(denied.status).toBe(403);
    expect(errorCode(denied)).toBe('LOCAL_UI_LIBRARY_FORBIDDEN_IN_EXTERNAL');
    const imported = result(await http.request(gitImportPath, 'POST', { kind: 'project', name: 'Preview grant project',
      designSystemId: system.systemId, source: source(profile.id, 'designs/project') }), importedProject);
    const project = (await http.external.store.access({ action: 'listTargets', userId: http.external.memberIds.admin }))
      .find(target => target.workingCopyId === imported.workingCopyId);
    if (!project) throw new Error('Missing project for preview grants');
    const projectScope = (projectKey: string, aclVersion: number) => '?projectKey=' + projectKey + '&aclVersion=' + aclVersion;
    expect((await http.request(endpoint + projectScope(http.external.b.projectKey, project.aclVersion))).status).toBe(404);
    const scoped = result(await http.request(endpoint + projectScope(project.projectKey, project.aclVersion)), save);
    const projectAsset = new URL('index.mjs', scoped.previewBase).pathname;
    expect((await http.external.raw(projectAsset, {}, 'GET', undefined, true)).status).toBe(200);
    await http.external.store.access({ action: 'setMembership', projectKey: project.projectKey, userId: http.external.memberIds.designer,
      expectedVersion: null, overrideRole: 'developer' });
    expect((await http.external.raw(projectAsset, {}, 'GET', undefined, true)).status).toBe(404);
    const originalGrant = new URL(view.previewBase + 'index.mjs').pathname;
    const cachedHead = await gitFixtureCommand(path.join(git.provider.directory, 'alpha/design-b.git'), 'rev-parse', 'main');
    for (const serial of [1, 2, 3]) {
      await git.provider.advanceMain(20, 'dist/index.mjs', 'export const version = ' + serial + ';');
      const synced = result(await http.request(endpoint + '/sync', 'POST', { expectedVersion: initial.syncStatus?.version }), save);
      expect(synced.syncStatus).toMatchObject({ status: 'synced' });
    }
    expect((await http.external.raw(originalGrant, {}, 'GET', undefined, true)).body).toContain('preview-fixture');
    const latestHead = await gitFixtureCommand(path.join(git.provider.directory, 'alpha/design-b.git'), 'rev-parse', 'main');
    await gitFixtureCommand(path.join(git.provider.directory, 'alpha/design-b.git'), 'update-ref', 'refs/heads/main', cachedHead, latestHead);
    const rewound = result(await http.request(endpoint + '/sync', 'POST', { expectedVersion: initial.syncStatus?.version }), save);
    expect(rewound.syncStatus).toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
    expect(await library.currentAssetOid(system.systemId)).toBe(latestHead);
    const unlinked = result(await http.request(endpoint, 'PUT', { mode: 'none', expectedVersion: view.version }), save);
    expect(unlinked.mode).toBe('none');
    expect((await http.external.raw(originalGrant, {}, 'GET', undefined, true)).body).toContain('preview-fixture');
  } finally { await http.close(); }
}, 45_000);

it('preflights an unresolved required library, enforces package identity, and keeps it attached until replacement', async () => {
  const http = await gitCreationHttp(git, 'local');
  try {
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const descriptor = 'designs/system/system.json';
    const original = JSON.parse(await gitFixtureCommand(bare(), 'show', 'main:' + descriptor));
    await git.provider.advanceMain(10, descriptor, JSON.stringify({ ...original, uiLibrary: packageSource }));
    const input = { name: 'Required UI', source: source(profile.id) };
    const inspect = result(await http.request(systemsPath + '/inspect-source', 'POST', { source: input.source }), inspectSystemSourceResponseSchema);
    expect(inspect).toMatchObject({ isEmpty: false, uiLibraryRequirement: { required: true, alreadyResolved: false, packageName: '@helpra/ui' } });
    for (const uiLibrary of [{ mode: 'none' }, { mode: 'in_same_repo', subdir: 'ui' }]) {
      const response = await http.request(systemsPath, 'POST', { ...input, uiLibrary });
      expect(response.status, response.body).toBe(422);
      expect(errorCode(response)).toBe('UI_LIBRARY_REQUIRED');
    }
    await git.provider.advanceMain(10, 'readme-only-ui/README.md', '# Package without a manifest');
    const incomplete = await http.request(systemsPath, 'POST', { ...input,
      uiLibrary: { mode: 'in_same_repo', subdir: 'readme-only-ui', initializeIfEmpty: true } });
    expect(incomplete.status, incomplete.body).toBe(422);
    expect(errorCode(incomplete)).toBe('UI_LIBRARY_REQUIRED');
    const localPath = path.join(git.directory, 'existing-ui');
    for (const [file, content] of uiPackageSeed('@fixture/wrong')) {
      const target = path.join(localPath, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const mismatch = await http.request(systemsPath, 'POST', { ...input, uiLibrary: { mode: 'local', localPath } });
    expect(mismatch.status, mismatch.body).toBe(422);
    expect(errorCode(mismatch)).toBe('UI_LIBRARY_PACKAGE_MISMATCH');
    expect(JSON.parse(await readFile(path.join(localPath, 'package.json'), 'utf8')).name).toBe('@fixture/wrong');
    const good = await http.request(systemsPath, 'POST', { ...input,
      uiLibrary: { mode: 'in_same_repo', subdir: 'ui', initializeIfEmpty: true } });
    expect(good.status, good.body).toBe(201);
    const view = result(await http.request(uiLibraryPath(importSystemId)), save);
    expect(view).toMatchObject({ mode: 'in_same_repo', required: true, distAvailable: false });
    const unlink = await http.request(uiLibraryPath(importSystemId) + '/git', 'DELETE', { expectedVersion: view.version });
    expect(unlink.status).toBe(409);
    expect(errorCode(unlink)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
    const none = await http.request(uiLibraryPath(importSystemId), 'PUT', { mode: 'none', expectedVersion: view.version });
    expect(none.status).toBe(409);
    expect(errorCode(none)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
    const gitEndpoint = gitSystemBindingUrl(importSystemId);
    const { version: gitVersion } = result(await http.request(gitEndpoint), gitSystemBindingSchema);
    const detach = () => http.request(gitEndpoint, 'DELETE', {}, gitVersion);
    const denied = await detach();
    expect(denied.status, denied.body).toBe(409);
    expect(errorCode(denied)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
    expect(result(await http.request(gitEndpoint), gitSystemBindingSchema).version).toBe(gitVersion);
    expect(result(await http.request(uiLibraryPath(importSystemId)), save)).toMatchObject({ required: true, available: true });
    const root = http.local?.workspace.designSystemRoot(importSystemId);
    if (!root) throw new Error('Missing local design system root');
    await rename(root, root + '-offline');
    const offline = await detach();
    expect(offline.status, offline.body).toBe(409);
    expect(errorCode(offline)).toBe('UI_LIBRARY_REQUIRED_CANNOT_UNLINK');
    await rename(root + '-offline', root);
    expect(await gitFixtureCommand(bare(), 'show', 'main:ui/package.json')).toContain('@helpra/ui');
    await writeFile(path.join(localPath, 'package.json'), uiPackageSeed('@helpra/ui').get('package.json') ?? '');
    const replacement = await http.request(uiLibraryPath(importSystemId), 'PUT',
      { expectedVersion: view.version, mode: 'local', localPath });
    expect(replacement.status, replacement.body).toBe(200);
    expect((await detach()).status).toBe(200);
  } finally { await http.close(); }
}, 45_000);

it('creates the design system and same-repository library in one initial Git commit', async () => {
  const empty = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(empty, 'local');
  try {
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const { mode: _mode, ...destination } = separateRepo(profile.id);
    const created = await http.request(systemsPath, 'POST', { name: 'Fresh system', source: { ...destination, subdir: 'design' } });
    expect(created.status, created.body).toBe(201);
    const { systemId } = result(created, importedSystem);
    const remote = path.join(empty.provider.directory, destination.repositoryPath + '.git');
    expect(await gitFixtureCommand(remote, 'rev-list', '--count', 'main')).toBe('1');
    const inventory = await gitFixtureCommand(remote, 'ls-tree', '-r', '--name-only', 'main');
    expect(inventory.split('\n')).toEqual(expect.arrayContaining([
      'design/system.json', 'design/README.md', 'design/tokens.json', 'design/design.lock.json', 'ui/package.json', 'ui/src/index.ts', 'ui/src/primitives/Button.tsx',
    ]));
    expect(result(await http.request(uiLibraryPath(systemId)), uiLibraryViewSchema)).toMatchObject({
      mode: 'in_same_repo', distAvailable: false,
    });
  } finally { await http.close(); await empty.close(); }
}, 45_000);

it('creates a managed local library with an empty path and retains user-owned external files', async () => {
  const home = path.join(git.directory, 'fixture-home');
  await mkdir(home, { recursive: true });
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home);
  const http = await gitCreationHttp(git, 'local');
  try {
    const creation = await http.request(systemsPath, 'POST', { name: 'Managed library', uiLibrary: { mode: 'local' } });
    expect(creation.status, creation.body).toBe(201);
    const { systemId } = result(creation, importedSystem);
    const endpoint = uiLibraryPath(systemId);
    const current = result(await http.request(endpoint), uiLibraryViewSchema);
    const folder = path.join(home, '.helpra', 'design', 'systems', systemId, 'ui');
    expect(current).toMatchObject({ mode: 'local', managedPath: folder, distAvailable: false });
    expect(await readFile(path.join(folder, 'src', 'index.ts'), 'utf8')).toContain('Button');
    const external = path.join(git.directory, 'existing-external-ui');
    for (const [file, content] of uiPackageSeed('@helpra/ui')) {
      const location = path.join(external, file);
      await mkdir(path.dirname(location), { recursive: true });
      await writeFile(location, content);
    }
    const replaced = await http.request(endpoint, 'PUT', { mode: 'local', localPath: external, expectedVersion: current.version });
    expect(replaced.status, replaced.body).toBe(200);
    const linked = result(replaced, save);
    const stale = await http.request(endpoint, 'DELETE', { expectedVersion: current.version });
    expect(stale.status).toBe(409);
    expect((await http.request(endpoint, 'DELETE', { expectedVersion: linked.version })).status).toBe(200);
    expect(await readFile(path.join(external, 'src', 'index.ts'), 'utf8')).toContain('Button');
    const another = await http.request(systemsPath, 'POST', { name: 'Managed library added later' });
    const secondId = result(another, importedSystem).systemId;
    const attached = result(await http.request(uiLibraryPath(secondId), 'PUT', { mode: 'local', expectedVersion: 0 }), save);
    expect(attached).toMatchObject({ mode: 'local', managedPath: path.join(home, '.helpra', 'design', 'systems', secondId, 'ui') });
    expect(attached.initialized).toBe(true);
  } finally { vi.unstubAllEnvs(); await http.close(); }
}, 30_000);

it('reconciles an incoming Git project and keeps an unsaved edit when the next remote commit arrives', async () => {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'local');
  try {
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const subdir = 'designs/project';
    const imported = await http.request(gitImportPath, 'POST', { kind: 'project', name: 'Git workspace',
      source: source(profile.id, subdir) });
    expect(imported.status, imported.body).toBe(201);
    const { workingCopyId } = result(imported, importedProject);
    const remote = path.join(fixture.provider.directory, importRepository + '.git');
    const files = (await gitFixtureCommand(remote, 'ls-tree', '-r', '--name-only', 'main', subdir)).split('\n');
    const file = files.find(candidate => candidate.startsWith(subdir + '/src/') && candidate.endsWith('.css'));
    const project = http.local?.workspace.findWorkingCopy(workingCopyId);
    if (!file || !project) throw new Error('Missing portable Git project source');
    const content = await gitFixtureCommand(remote, 'show', 'main:' + file);
    const destination = path.join(project.rootPath, file.slice(subdir.length + 1));
    await fixture.provider.advanceMain(10, file, content + '\n/* upstream marker */\n');
    const endpoint = '/api/working-copies/' + workingCopyId + '/git-auto-sync';
    const bound = result(await http.request(endpoint), gitAutoSyncViewSchema);
    expect(await checkedAutoSync(http, endpoint, bound.version)).toMatchObject({ status: 'synced' });
    expect(await readFile(destination, 'utf8')).toContain('upstream marker');
    await writeFile(destination, content + '\n/* local marker */\n');
    await fixture.provider.advanceMain(10, file, content + '\n/* next marker */\n');
    expect(await checkedAutoSync(http, endpoint, bound.version))
      .toMatchObject({ status: 'conflict', lastErrorCode: 'git_non_fast_forward_conflict' });
    expect(await readFile(destination, 'utf8')).toContain('local marker');
  } finally { await http.close(); await fixture.close(); }
}, 40_000);

it('keeps an explicit unlink and excludes the previous custom UI subtree on root reimport', async () => {
  const fixture = await gitCreationFixture({ unseededSecond: true });
  const http = await gitCreationHttp(fixture, 'local');
  try {
    const workspace = http.local?.workspace;
    if (!workspace) throw new Error('Missing local workspace');
    const root = path.join(fixture.directory, 'root-system');
    await cp(path.join(fixture.directory, 'source', 'designs', 'system'), root, { recursive: true });
    const descriptor = JSON.parse(await readFile(path.join(root, 'system.json'), 'utf8'));
    const uiSubdir = 'kits/library';
    await writeFile(path.join(root, 'system.json'), JSON.stringify({ ...descriptor,
      uiLibrary: { ...packageSource, subdir: uiSubdir, required: false } }));
    for (const [name, content] of uiPackageSeed('@helpra/ui')) {
      const file = path.join(root, uiSubdir, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    await fixture.provider.seedDirectory(20, root);
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const { mode: _mode, ...source } = separateRepo(profile.id);
    const exact = await http.request(systemsPath + '/inspect-source', 'POST', {
      source: { ...source, subdir: uiSubdir }, packageOnly: true,
    });
    expect(result(exact, uiLibraryInspectionSchema)).toMatchObject({ packageState: 'valid', remoteOid: expect.any(String) });
    const imported = { name: 'Original system', source };
    const created = result(await http.request(systemsPath, 'POST', imported), importedSystem);
    const endpoint = uiLibraryPath(created.systemId);
    const library = result(await http.request(endpoint), save);
    expect(library.mode).toBe('in_same_repo');
    expect(result(await http.request(endpoint, 'PUT', { mode: 'none', expectedVersion: library.version }), save).mode).toBe('none');
    await fixture.provider.advanceMain(20, 'README.md', 'Incoming head still declares the previous library');
    const syncEndpoint = systemsPath + '/' + created.systemId + '/git-sync';
    const current = result(await http.request(syncEndpoint), gitAutoSyncViewSchema);
    expect((await checkedAutoSync(http, syncEndpoint, current.version)).status).toBe('synced');
    expect(result(await http.request(endpoint), save).mode).toBe('none');
    const bindingEndpoint = gitSystemBindingUrl(created.systemId);
    const binding = result(await http.request(bindingEndpoint), gitSystemBindingSchema);
    const detached = await http.request(bindingEndpoint, 'DELETE', {}, binding.version);
    expect(detached.status, detached.body).toBe(200);
    const localRoot = workspace.designSystemRoot(created.systemId);
    await workspace.removeDesignSystem(created.systemId);
    await rename(localRoot, path.join(fixture.directory, 'previous-system'));
    expect(JSON.parse(await gitFixtureCommand(path.join(fixture.provider.directory, 'alpha/design-b.git'), 'show', 'main:system.json')).uiLibrary?.subdir).toBe(uiSubdir);
    const importedAgain = await http.request(systemsPath, 'POST', { ...imported, uiLibrary: { mode: 'none' } });
    expect(importedAgain.status, importedAgain.body).toBe(201);
    const reimported = await readDesignSystem(workspace, created.systemId);
    expect(reimported.system.uiLibrary).toBeUndefined();
    expect(result(await http.request(endpoint), save)).toMatchObject({ mode: 'none' });
    expect([...reimported.members.keys()].some(name => name.startsWith(uiSubdir + '/'))).toBe(false);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('keeps other bindings working after a user-owned local library moves', async () => {
  const fixture = await gitCreationFixture();
  let http = await gitCreationHttp(fixture, 'local');
  try {
    const root = path.join(fixture.directory, 'user-library');
    for (const [name, content] of uiPackageSeed('@helpra/ui')) {
      const file = path.join(root, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const moved = result(await http.request(systemsPath, 'POST', { name: 'User library', uiLibrary: { mode: 'local', localPath: root } }), importedSystem);
    const independent = result(await http.request(systemsPath, 'POST', { name: 'Independent', source: source(profile.id) }), importedSystem);
    await http.close();
    await rename(root, root + '-moved');
    http = await gitCreationHttp(fixture, 'local');
    expect(result(await http.request(uiLibraryPath(moved.systemId)), save)).toMatchObject({ mode: 'local', available: false });
    const endpoint = systemsPath + '/' + independent.systemId + '/git-sync';
    const status = result(await http.request(endpoint), gitAutoSyncViewSchema);
    expect((await checkedAutoSync(http, endpoint, status.version)).status).toBe('synced');
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('checks authority and the system ID before sending a UI seed, then resumes an interrupted publication', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const { external } = http;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const input = { name: 'Library publication', source: source(profile.id), uiLibrary: {
      ...separateRepo(profile.id), initializeIfEmpty: true, expectedRemoteOid: null,
    } };
    const member = await external.session('designer');
    const denied = await external.raw(systemsPath, member.headers, 'POST', input);
    expect(denied.status).toBe(403);
    expect(fixture.provider.traffic.filter(request => request.url.includes('git-receive-pack'))).toHaveLength(0);
    const complete = fixture.provider.interruptPush();
    try {
      const interrupted = await http.request(systemsPath, 'POST', input);
      expect(interrupted.status, interrupted.body).toBe(503);
      await complete(true);
      await external.stop();
      await external.restart();
      const restored = result(await http.request(uiLibraryPath(importSystemId)), save);
      expect(restored).toMatchObject({ mode: 'git_ui_package', available: true });
      const head = await gitFixtureCommand(path.join(fixture.provider.directory, 'alpha/design-b.git'), 'rev-parse', 'main');
      expect(head).toMatch(/^[a-f0-9]{40}$/u);
      const writes = fixture.provider.traffic.filter(request => request.url.includes('git-receive-pack')).length;
      const duplicate = await http.request(systemsPath, 'POST', {
        ...input, uiLibrary: { ...input.uiLibrary, subdir: 'another-kit', expectedRemoteOid: head },
      });
      expect(duplicate.status, duplicate.body).toBe(409);
      expect(fixture.provider.traffic.filter(request => request.url.includes('git-receive-pack'))).toHaveLength(writes);
    } finally { await complete(false); }
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('replays the prepared Git objects after the first process stops before push and fences ordinary creation', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const { external } = http;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const destination = result(await http.request(externalIntegrationApi.profiles, 'POST', { ...importProfile, label: 'UI team' }), gitProfileSchema);
    const unrelated = result(await http.request(externalIntegrationApi.profiles, 'POST', { ...importProfile, label: 'Other team' }), gitProfileSchema);
    const input = { name: 'Recovering library system', source: source(profile.id), uiLibrary: {
      ...separateRepo(destination.id), initializeIfEmpty: true, expectedRemoteOid: null,
    } };
    const { RemoteRef } = await import('../../src/service/external/git/remote-ref.js');
    const mockPush = vi.spyOn(RemoteRef.prototype, 'push').mockRejectedValueOnce(new Error('Process stopped before spawning Git'));
    try {
      expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500);
      const normal = await external.raw('/api/operations/design_create_design_system', http.headers, 'POST',
        { name: 'Competing system', slug: importSystemId });
      expect(errorCode(normal)).toBe('source_conflict');
      await expect(external.editor.workspace.registerDesignSystem({ rootPath: path.join(fixture.directory, 'source', 'designs', 'system') }))
        .rejects.toMatchObject({ code: 'source_conflict' });
      for (const current of [profile, destination]) {
        const changed = await http.request(externalIntegrationApi.profiles + '/' + current.id, 'PATCH', {
          ...importProfile, label: current.label, baseOrigin: 'https://changed.example.test',
        }, current.version);
        expect(errorCode(changed)).toBe('git_profile_in_use_conflict');
      }
      const changed = await http.request(externalIntegrationApi.profiles + '/' + unrelated.id, 'PATCH', {
        ...importProfile, label: 'Renamed unrelated team',
      }, unrelated.version);
      expect(result(changed, gitProfileSchema).version).toBe(unrelated.version + 1);
      expect(fixture.provider.traffic.filter(entry => entry.url.includes('git-receive-pack'))).toHaveLength(0);
    } finally { mockPush.mockRestore(); }
    await external.stop();
    await external.restart();
    expect(result(await http.request(uiLibraryPath(importSystemId)), save)).toMatchObject({ mode: 'git_ui_package', available: true });
    const repo = path.join(fixture.provider.directory, 'alpha/design-b.git');
    expect(await gitFixtureCommand(repo, 'rev-list', '--count', 'main')).toBe('1');
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('releases the seed journal after a definitive receive-pack rejection', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const repo = path.join(fixture.provider.directory, 'alpha/design-b.git');
    const hook = path.join(repo, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const input = { name: 'Rejected seed', slug: 'seed-rejection', uiLibrary: {
      ...separateRepo(profile.id), initializeIfEmpty: true, expectedRemoteOid: null,
    } };
    const denied = await http.request(systemsPath, 'POST', input);
    expect(errorCode(denied)).toBe('git_push_rejected');
    expect((await http.request(uiLibraryPath(input.slug))).status).toBe(404);
    const { rm } = await import('node:fs/promises');
    await rm(hook);
    const retried = await http.request(systemsPath, 'POST', input);
    expect(retried.status, retried.body).toBe(201);
    expect(result(await http.request(uiLibraryPath(input.slug)), save)).toMatchObject({ mode: 'git_ui_package', available: true });
    const writes = fixture.provider.traffic.filter(item => item.url.includes('git-receive-pack')).length;
    expect(result(await http.request(systemsPath, 'POST', input), importedSystem).systemId).toBe(input.slug);
    expect(fixture.provider.traffic.filter(item => item.url.includes('git-receive-pack'))).toHaveLength(writes);
    const endpoint = uiLibraryPath(input.slug);
    const current = result(await http.request(endpoint), save);
    const head = await gitFixtureCommand(repo, 'rev-parse', 'main');
    const replacement = await http.request(endpoint, 'PUT', { ...input.uiLibrary, subdir: 'replacement',
      expectedVersion: current.version, expectedRemoteOid: head,
    });
    expect(replacement.status, replacement.body).toBe(200);
    expect(result(replacement, save).binding?.subdir).toBe('replacement');
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('rolls a UI unlink forward after the new descriptor reaches disk before SQLite finalization', async () => {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const { external } = http;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const system = result(await http.request(systemsPath, 'POST', { name: 'Atomic unlink', source: source(profile.id),
      uiLibrary: { mode: 'in_same_repo', subdir: 'kits/atomic', initializeIfEmpty: true } }), importedSystem);
    const endpoint = uiLibraryPath(system.systemId);
    const previous = result(await http.request(endpoint), save);
    const store = external.store;
    const send = store.integration.bind(store);
    const spy = vi.spyOn(store, 'integration').mockImplementation((action, ...rest) => action.action === 'finishUiEdit'
      ? Promise.reject(new Error('CAS fixture interrupted')) : send(action, ...rest));
    try {
      expect((await http.request(endpoint, 'PUT', { mode: 'none', expectedVersion: previous.version })).status).toBeGreaterThanOrEqual(500);
      expect(await store.integration({ action: 'readUiEdit', systemId: system.systemId })).toMatchObject({ committed: false });
      expect((await readDesignSystem(external.editor.workspace, system.systemId)).system.uiLibrary).toBeUndefined();
      expect((await store.integration({ action: 'readUiVersion', systemId: system.systemId })).version).toBe(previous.version);
    } finally { spy.mockRestore(); }
    const readme = path.join(external.editor.workspace.designSystemRoot(system.systemId), 'README.md');
    await writeFile(readme, 'Independent design system edit');
    const statusPath = systemsPath + '/' + system.systemId + '/git-sync';
    const status = result(await http.request(statusPath), gitAutoSyncViewSchema);
    expect((await checkedAutoSync(http, statusPath, status.version)).status).toBe('synced');
    expect(await readFile(readme, 'utf8')).toBe('Independent design system edit');
    expect(await store.integration({ action: 'readUiEdit', systemId: system.systemId })).toBeNull();
    expect(await store.integration({ action: 'readSystemUiCache', systemId: system.systemId })).toMatchObject({ oid: null });
    expect(result(await http.request(endpoint), save)).toMatchObject({ mode: 'none', version: previous.version + 1 });
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it.each(['git_ui_package', 'shared_package'] as const)('keeps an explicit optional %s optional during inspection and import', async kind => {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const descriptor = 'designs/system/system.json';
    const repo = path.join(fixture.provider.directory, importRepository + '.git');
    const original = JSON.parse(await gitFixtureCommand(repo, 'show', 'main:' + descriptor));
    await fixture.provider.advanceMain(10, descriptor, JSON.stringify({ ...original, uiLibrary: {
      kind, sourceId: 'missing-fixture', packageName: '@helpra/ui', required: false,
    } }));
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const selected = source(profile.id);
    const inspected = result(await http.request(systemsPath + '/inspect-source', 'POST', { source: selected }), inspectSystemSourceResponseSchema);
    expect(inspected.uiLibraryRequirement).toMatchObject({ required: false, alreadyResolved: false });
    const imported = result(await http.request(systemsPath, 'POST', { source: selected, name: 'Optional package',
      uiLibrary: { mode: 'none' } }), importedSystem);
    expect(result(await http.request(uiLibraryPath(imported.systemId)), save)).toMatchObject({ mode: 'none', required: false });
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('validates staged tokens and rule documents before sending a seed', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const descriptor = 'designs/system/system.json';
    const repo = path.join(fixture.provider.directory, importRepository + '.git');
    const original = JSON.parse(await gitFixtureCommand(repo, 'show', 'main:' + descriptor));
    const token = Object.values(original.tokens).find((item): item is string => typeof item === 'string');
    if (!token) throw new Error('Missing token fixture');
    const tokenPath = 'designs/system/' + token.replace(/^design-system\//u, '');
    const tokenContents = await gitFixtureCommand(repo, 'show', 'main:' + tokenPath);
    const input = { name: 'Validation before seed', source: source(profile.id), uiLibrary: {
      ...separateRepo(profile.id), initializeIfEmpty: true, expectedRemoteOid: null,
    } };
    await fixture.provider.advanceMain(10, tokenPath, '{ invalid');
    const invalidTokens = await http.request(systemsPath, 'POST', input);
    expect(invalidTokens.status, invalidTokens.body).toBeGreaterThanOrEqual(400);
    await fixture.provider.advanceMain(10, tokenPath, tokenContents);
    const [rule] = Object.keys(original.rules);
    if (!rule) throw new Error('Missing rule fixture');
    await fixture.provider.advanceMain(10, descriptor, JSON.stringify({ ...original,
      rules: { ...original.rules, [rule]: { ...original.rules[rule], path: 'design-system/missing.md' } },
    }));
    const invalidRule = await http.request(systemsPath, 'POST', input);
    expect(invalidRule.status, invalidRule.body).toBeGreaterThanOrEqual(400);
    expect(fixture.provider.traffic.filter(item => item.url.includes('git-receive-pack'))).toHaveLength(0);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('rejects an obsolete lease when the push never starts and the ref advances', async () => {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const repo = path.join(fixture.provider.directory, 'alpha/design-b.git');
    const expectedRemoteOid = await gitFixtureCommand(repo, 'rev-parse', 'main');
    const input = { name: 'Lease before initialization', source: source(profile.id), uiLibrary: {
      ...separateRepo(profile.id), subdir: 'new-kit', initializeIfEmpty: true, expectedRemoteOid,
    } };
    const { RemoteRef } = await import('../../src/service/external/git/remote-ref.js');
    const interrupted = vi.spyOn(RemoteRef.prototype, 'push').mockRejectedValueOnce(new Error('Remote outcome unknown'));
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { interrupted.mockRestore(); }
    const head = await fixture.provider.advanceMain(20, 'README.md', 'Concurrent ref movement');
    await external.stop();
    await external.restart();
    expect((await http.request(uiLibraryPath(importSystemId))).status).toBe(404);
    const outdated = await http.request(systemsPath, 'POST', input);
    expect(errorCode(outdated)).toBe('git_baseline_conflict');
    expect(await gitFixtureCommand(repo, 'rev-parse', 'main')).toBe(head);
    const fresh = await http.request(systemsPath, 'POST', { ...input, uiLibrary: { ...input.uiLibrary, expectedRemoteOid: head } });
    expect(fresh.status, fresh.body).toBe(201);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('validates a custom local root before sending the seed and resumes after staging was published before registration', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'local');
  try {
    const workspace = http.local?.workspace;
    if (!workspace) throw new Error('Missing local workspace');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const input = { name: 'Staged local system', slug: 'staged-local-system', uiLibrary: {
      ...separateRepo(profile.id), expectedRemoteOid: null, initializeIfEmpty: true,
    } };
    const receive = () => fixture.provider.traffic.filter(entry => entry.url.includes('git-receive-pack')).length;
    const blocked = await http.request(systemsPath, 'POST', { ...input, rootPath: 'relative-folder' });
    expect(blocked.status, blocked.body).toBe(400);
    expect(receive()).toBe(0);
    const rootPath = path.join(fixture.directory, 'custom-system');
    await mkdir(rootPath);
    const fault = vi.spyOn(workspace, 'registerDesignSystem').mockRejectedValueOnce(new Error('Registry interrupted after publish'));
    try {
      const partial = await http.request(systemsPath, 'POST', { ...input, rootPath });
      expect(partial.status, partial.body).toBeGreaterThanOrEqual(500);
      expect(JSON.parse(await readFile(path.join(rootPath, 'system.json'), 'utf8'))).toMatchObject({ id: input.slug });
      expect((await workspace.listDesignSystems()).find(item => item.systemId === input.slug)).toBeUndefined();
    } finally { fault.mockRestore(); }
    const published = receive();
    expect(published).toBeGreaterThan(0);
    const otherRoot = path.join(fixture.directory, 'other-system');
    const changed = await http.request(systemsPath, 'POST', { ...input, rootPath: otherRoot });
    expect(changed.status, changed.body).toBe(409);
    expect(errorCode(changed)).toBe('operation_conflict');
    expect(receive()).toBe(published);
    const retried = await http.request(systemsPath, 'POST', { ...input, rootPath });
    expect(retried.status, retried.body).toBe(201);
    expect(receive()).toBe(published);
    expect(await workspace.sharedPackages.capture('helpra-ui', input.slug)).toMatchObject({ packageName: '@helpra/ui' });

    const verifiedRoot = await workspace.designSystemRoot(input.slug);
    expect(verifiedRoot).toBe(rootPath);
    await workspace.removeDesignSystem(input.slug);
    await cp(rootPath, otherRoot, { recursive: true });
    await workspace.registerDesignSystem({ rootPath: otherRoot });
    const replay = await http.request(systemsPath, 'POST', { ...input, rootPath });
    expect(replay.status, replay.body).toBe(409);
    expect(errorCode(replay)).toBe('operation_conflict');
    expect(receive()).toBe(published);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('does not resend a started seed when the Git ref was reset after a lost response', async () => {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const remote = path.join(fixture.provider.directory, 'alpha/design-b.git');
    const expectedRemoteOid = await gitFixtureCommand(remote, 'rev-parse', 'main');
    const input = { name: 'Lost seed response', slug: 'lost-seed-response', uiLibrary: {
      ...separateRepo(profile.id), subdir: 'new-kit', expectedRemoteOid, initializeIfEmpty: true,
    } };
    const { RemoteRef } = await import('../../src/service/external/git/remote-ref.js');
    const push = RemoteRef.prototype.push;
    const fault = vi.spyOn(RemoteRef.prototype, 'push').mockImplementationOnce(async function (this: InstanceType<typeof RemoteRef>, ...args) {
      await push.apply(this, args);
      throw new Error('Connection closed after the remote accepted the seed');
    });
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { fault.mockRestore(); }
    const oid = await gitFixtureCommand(remote, 'rev-parse', 'main');
    expect(oid).not.toBe(expectedRemoteOid);
    await gitFixtureCommand(remote, 'update-ref', 'refs/heads/main', expectedRemoteOid);
    const receives = fixture.provider.traffic.filter(entry => entry.url.includes('git-receive-pack')).length;
    await external.stop();
    await external.restart();
    expect((await http.request(systemsPath, 'POST', input)).status).toBe(409);
    expect(await gitFixtureCommand(remote, 'rev-parse', 'main')).toBe(expectedRemoteOid);
    expect(fixture.provider.traffic.filter(entry => entry.url.includes('git-receive-pack'))).toHaveLength(receives);
    expect((await external.store.integration({ action: 'listSeedPins' }))).toHaveLength(1);
    const decision = { action: 'abandon', target: 'ui', systemId: input.slug, oid, expectedHead: expectedRemoteOid };
    const denied = await external.raw(externalIntegrationApi.publications, (await external.session('designer')).headers, 'POST', decision);
    expect(denied.status, denied.body).toBe(403);
    const changed = await http.request(externalIntegrationApi.publications, 'POST', { ...decision, expectedHead: oid });
    expect(changed.status, changed.body).toBe(409);
    expect(await external.store.integration({ action: 'listSeedPins' })).toHaveLength(1);
    const abandoned = await http.request(externalIntegrationApi.publications, 'POST', decision);
    expect(abandoned.status, abandoned.body).toBe(200);
    expect(await external.store.integration({ action: 'listSeedPins' })).toHaveLength(0);
    expect(fixture.provider.traffic.filter(entry => entry.url.includes('git-receive-pack'))).toHaveLength(receives);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('keeps an uncommitted library receipt snapshot even after a neighbor advances twice on the same Git ref', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const input = { name: 'Pending library', slug: 'pending-library', uiLibrary: {
      ...separateRepo(profile.id), expectedRemoteOid: null, initializeIfEmpty: true,
    } };
    const { RemoteRef } = await import('../../src/service/external/git/remote-ref.js');
    const push = RemoteRef.prototype.push;
    const fault = vi.spyOn(RemoteRef.prototype, 'push').mockImplementationOnce(async function (this: InstanceType<typeof RemoteRef>, ...args) {
      await push.apply(this, args);
      throw new Error('Connection closed after the remote accepted the seed');
    });
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { fault.mockRestore(); }
    const remote = path.join(fixture.provider.directory, 'alpha/design-b.git');
    const oid = await gitFixtureCommand(remote, 'rev-parse', 'main');
    const neighbor = result(await http.request(systemsPath, 'POST', { name: 'Neighbor', slug: 'neighbor', uiLibrary: {
      ...separateRepo(profile.id), expectedRemoteOid: oid, initializeIfEmpty: false,
    } }), importedSystem);
    const endpoint = uiLibraryPath(neighbor.systemId);
    const version = result(await http.request(endpoint), save).syncStatus?.version;
    for (const edit of ['First update', 'Second update']) {
      await fixture.provider.advanceMain(20, 'README.md', edit);
      await expect.poll(async () => result(await http.request(endpoint + '/sync', 'POST', {
        expectedVersion: version,
      }), save).syncOutcome, { timeout: 12_000 }).toBe('checked');
    }
    expect(result(await http.request(systemsPath, 'POST', input), importedSystem).systemId).toBe(input.slug);
    expect(await external.editor.workspace.sharedPackages.capture('helpra-ui', input.slug)).toMatchObject({ packageName: '@helpra/ui' });
    expect(await external.store.integration({ action: 'listSeedPins' })).toHaveLength(0);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('releases an ordinary managed system reservation on restart when creation stopped before staging', async () => {
  const fixture = await gitCreationFixture();
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const store = external.store;
    const real = store.integration.bind(store);
    const inject = vi.spyOn(store, 'integration').mockImplementation(async (action, ...rest) => {
      const result = await real(action, ...rest);
      if (action.action === 'reserveSystem' && action.systemId === 'crash-before-create') throw new Error('Interrupted after reserve');
      return result;
    });
    const input = { name: 'Recovered reservation', slug: 'crash-before-create' };
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { inject.mockRestore(); }
    expect(await store.integration({ action: 'listManagedSystemReservations' })).toHaveLength(1);
    await external.stop();
    await external.restart();
    await external.editor.git.uiLibraries();
    expect(await external.store.integration({ action: 'listManagedSystemReservations' })).toHaveLength(0);
    const created = await http.request(systemsPath, 'POST', input);
    expect(created.status, created.body).toBe(201);
    expect(result(created, importedSystem).systemId).toBe(input.slug);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('validates a legacy standalone receipt and reconciles an accepted seed after token rotation', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const libraries = await external.editor.git.uiLibraries();
    if (!libraries) throw new Error('Missing UI library service');
    const input = { name: 'Legacy pending seed', slug: 'legacy-pending-seed', uiLibrary: {
      ...separateRepo(profile.id), expectedRemoteOid: null, initializeIfEmpty: true,
    } };
    const refuse = vi.spyOn(libraries, 'edit').mockRejectedValueOnce(new Error('Process stopped before setting the library'));
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { refuse.mockRestore(); }
    expect(await external.store.access({ action: 'readSystem', systemId: input.slug })).toMatchObject({ createdByUserId: external.memberIds.admin });
    const dir = path.join(external.editor.workspace.stateDir, 'git-ui-publications');
    const pending = (await readdir(dir)).find(name => name.endsWith('.json'));
    if (!pending) throw new Error('Missing pending publication');
    const filename = path.join(dir, pending);
    const receipt = JSON.parse(await readFile(filename, 'utf8'));
    delete receipt.creation.staged;
    delete receipt.creation.fingerprint;
    delete receipt.profile;
    delete receipt.phase;
    await external.store.integration({ action: 'unpinSeed', key: 'ui:' + input.slug });
    await writeFile(filename, JSON.stringify(receipt));
    const decision = { target: 'ui', action: 'reconcile', oid: receipt.oid, systemId: input.slug };
    const receives = () => fixture.provider.traffic.filter(entry => entry.url.includes('git-receive-pack')).length;
    const before = receives();

    const integration = external.store.integration.bind(external.store);
    const crash = vi.spyOn(external.store, 'integration').mockImplementation(async (command, ...args) => {
      const result = await integration(command, ...args);
      if (command.action === 'pinSeed' && command.key === 'ui:' + input.slug) throw new Error('Stopped after persisting legacy seed pin');
      return result;
    });
    try {
      const interrupted = await http.request(externalIntegrationApi.publications, 'POST', decision);
      expect(interrupted.status, interrupted.body).toBeGreaterThanOrEqual(500);
    } finally { crash.mockRestore(); }
    expect(JSON.parse(await readFile(filename, 'utf8'))).not.toHaveProperty('profile');
    fixture.provider.rotateToken('replacement-fixture-token');
    expect(await external.store.integration({ action: 'listSeedPins' })).toHaveLength(1);
    const rotated = await http.request(externalIntegrationApi.profiles + "/" + profile.id, 'PATCH',
      { ...importProfile, secret: 'replacement-fixture-token' }, profile.version);
    expect(rotated.status, rotated.body).toBe(200);
    expect(result(rotated, gitProfileSchema)).toMatchObject({ version: profile.version + 1, account: profile.account });
    const reconciled = await http.request(externalIntegrationApi.publications, 'POST', decision);
    expect(reconciled.status, reconciled.body).toBe(200);
    expect(receives()).toBe(before);
    expect(await external.store.integration({ action: 'listSeedPins' })).toHaveLength(0);
    expect(await external.editor.workspace.sharedPackages.capture('helpra-ui', input.slug)).toMatchObject({ packageName: '@helpra/ui' });
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('serializes a pending attach becoming active against snapshot collection', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const neighbor = result(await http.request(systemsPath, 'POST', { name: 'Existing library neighbor', uiLibrary: {
      ...separateRepo(profile.id), expectedRemoteOid: null, initializeIfEmpty: true,
    } }), importedSystem);
    const victim = result(await http.request(systemsPath, 'POST', { name: 'Existing library attach' }), importedSystem);
    const remote = path.join(fixture.provider.directory, 'alpha/design-b.git');
    const oid = await gitFixtureCommand(remote, 'rev-parse', 'main');
    const store = external.store;
    const run = store.integration.bind(store);
    const fault = vi.spyOn(store, 'integration').mockImplementation(async (action, ...rest) => {
      if (action.action === 'finishUiEdit' && action.receipt.binding.systemId === victim.systemId) throw new Error('Pending SQLite edit');
      return run(action, ...rest);
    });
    try {
      const attach = await http.request(uiLibraryPath(victim.systemId), 'PUT', {
        ...separateRepo(profile.id), expectedVersion: 0, expectedRemoteOid: oid, initializeIfEmpty: false,
      });
      expect(attach.status, attach.body).toBeGreaterThanOrEqual(500);
      expect(await store.integration({ action: 'listPendingUiCaches' })).toEqual([expect.objectContaining({ oid })]);
    } finally { fault.mockRestore(); }
    const libraries = await external.editor.git.uiLibraries();
    if (!libraries) throw new Error('Missing UI library service');
    const { recoverUiBindingEdit } = await import('../../src/service/external/git/ui-binding-edit.js');
    const endpoint = uiLibraryPath(neighbor.systemId);
    const version = result(await http.request(endpoint), save).syncStatus?.version;
    await fixture.provider.advanceMain(20, 'README.md', 'First advance after attach');
    const refresh = async () => {
      await expect.poll(async () => result(await http.request(endpoint + '/sync', 'POST', {
        expectedVersion: version,
      }), save).syncOutcome, { timeout: 12_000 }).toBe('checked');
    };
    await refresh();

    let collected = () => {};
    let release = () => {};
    let editing = () => {};
    const collecting = new Promise<void>(resolve => { collected = resolve; });
    const editRead = new Promise<void>(resolve => { editing = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const race = vi.spyOn(store, 'integration').mockImplementation(async (action, ...rest) => {
      const result = await run(action, ...rest);
      if (action.action === 'listUiCacheReferences' && action.repositoryPath === 'alpha/design-b') {
        collected();
        await paused;
      }
      if (action.action === 'readUiEdit' && action.systemId === victim.systemId) editing();
      return result;
    });
    const advanced = fixture.provider.advanceMain(20, 'README.md', 'Second advance after attach').then(refresh);
    try {
      await collecting;
      const recover = recoverUiBindingEdit(libraries, victim.systemId);
      try {
        await editRead;
        expect(race.mock.calls.some(([action]) => action.action === 'finishUiEdit' && action.receipt.binding.systemId === victim.systemId)).toBe(false);
      } finally { release(); }
      await Promise.all([recover, advanced]);
    } finally { release(); await advanced; race.mockRestore(); }
    expect(await store.integration({ action: 'listSeedPins' })).toHaveLength(0);
    expect(libraries.currentAssetOid(victim.systemId)).toBe(oid);
    expect(await external.editor.workspace.sharedPackages.capture('helpra-ui', victim.systemId)).toMatchObject({ packageName: '@helpra/ui' });
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

for (const interruption of ['before SQLite cleanup', 'after SQLite cleanup', 'before staging'] as const) {
  it('cleans managed creation on restart after interruption ' + interruption, async () => {
    const fixture = await gitCreationFixture();
    const http = await gitCreationHttp(fixture, 'external');
    try {
      const external = http.external;
      if (!external) throw new Error('Missing external fixture');
      const workspace = external.editor.workspace;
      const systemId = 'interrupted-cleanup';
      const marker = path.join(workspace.workspaceRoot, 'systems', '.reservations', systemId);
      const receiptDir = path.join(workspace.stateDir, 'system-create-receipts');
      const run = external.store.integration.bind(external.store);
      // A regular file at the receipt directory prevents even starting staging.
      if (interruption === 'before staging') await writeFile(receiptDir, '');
      const fault = vi.spyOn(external.store, 'integration').mockImplementation(async (action, ...rest) => {
        if (action.action === 'releaseSystem' && action.systemId === systemId) {
          await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
          if (interruption === 'after SQLite cleanup') await run(action, ...rest);
          throw new Error('Stopped during reservation cleanup');
        }
        return run(action, ...rest);
      });
      try {
        expect((await http.request(systemsPath, 'POST', { name: 'Interrupted managed system', slug: systemId })).status).toBeGreaterThanOrEqual(500);
      } finally { fault.mockRestore(); }
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      if (interruption === 'before staging') await (await import('node:fs/promises')).rm(receiptDir);
      else expect(await readdir(receiptDir)).toHaveLength(1);
      expect(await external.store.integration({ action: 'listManagedSystemReservations' })).toHaveLength(interruption === 'after SQLite cleanup' ? 0 : 1);
      await external.stop();
      await external.restart();
      await external.editor.git.uiLibraries();
      expect(await external.store.integration({ action: 'listManagedSystemReservations' })).toHaveLength(0);
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      if (interruption === 'before staging') {
        expect((await http.request(systemsPath, 'POST', { name: 'Interrupted managed system', slug: systemId })).status).toBe(201);
      } else {
        expect(await readdir(receiptDir)).toHaveLength(0);
        expect(await external.store.access({ action: 'readSystem', systemId })).toMatchObject({ createdByUserId: external.memberIds.admin });
      }
    } finally { await http.close(); await fixture.close(); }
  }, 45_000);
}

it('reconciles a pending import after rotating the Git credential for its accepted UI seed', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const { RemoteRef } = await import('../../src/service/external/git/remote-ref.js');
    const push = RemoteRef.prototype.push;
    const lost = vi.spyOn(RemoteRef.prototype, 'push').mockImplementationOnce(async function (this: InstanceType<typeof RemoteRef>, ...args) {
      await push.apply(this, args);
      throw new Error('Remote acknowledged the seed before the connection closed');
    });
    try {
      const imported = await http.request(systemsPath, 'POST', { name: 'Pending Git import', source: source(profile.id), uiLibrary: {
        ...separateRepo(profile.id), expectedRemoteOid: null, initializeIfEmpty: true,
      } });
      expect(imported.status, imported.body).toBeGreaterThanOrEqual(500);
    } finally { lost.mockRestore(); }
    const remote = path.join(fixture.provider.directory, 'alpha/design-b.git');
    const oid = await gitFixtureCommand(remote, 'rev-parse', 'main');
    const receives = () => fixture.provider.traffic.filter(entry => entry.url.includes('git-receive-pack')).length;
    const before = receives();
    fixture.provider.rotateToken('new-import-fixture-token');
    const rotated = await http.request(externalIntegrationApi.profiles + '/' + profile.id, 'PATCH',
      { ...importProfile, secret: 'new-import-fixture-token' }, profile.version);
    expect(rotated.status, rotated.body).toBe(200);
    const reconciled = await http.request(externalIntegrationApi.publications, 'POST',
      { target: 'import', action: 'reconcile', oid, systemId: importSystemId });
    expect(reconciled.status, reconciled.body).toBe(200);
    expect(receives()).toBe(before);
    expect(await external.store.integration({ action: 'listSeedPins' })).toHaveLength(0);
    expect(await external.editor.workspace.sharedPackages.capture('helpra-ui', importSystemId)).toMatchObject({ packageName: '@helpra/ui' });
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('lets an administrator release an ambiguous legacy receipt while leaving Git and the directory intact', async () => {
  const fixture = await gitCreationFixture({ emptySecond: true });
  const http = await gitCreationHttp(fixture, 'external');
  try {
    const external = http.external;
    if (!external) throw new Error('Missing external fixture');
    const workspace = external.editor.workspace;
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const input = { name: 'Ambiguous legacy seed', slug: 'ambiguous-legacy-seed', uiLibrary: {
      ...separateRepo(profile.id), expectedRemoteOid: null, initializeIfEmpty: true,
    } };
    const fault = vi.spyOn(workspace, 'registerDesignSystem').mockRejectedValueOnce(new Error('Working folder left before registration'));
    try { expect((await http.request(systemsPath, 'POST', input)).status).toBeGreaterThanOrEqual(500); }
    finally { fault.mockRestore(); }
    const dir = path.join(workspace.stateDir, 'git-ui-publications');
    const pending = (await readdir(dir)).find(name => name.endsWith('.json'));
    if (!pending) throw new Error('Missing pending publication');
    const filename = path.join(dir, pending);
    const receipt = JSON.parse(await readFile(filename, 'utf8'));
    expect(receipt.phase).toBe('push_started');
    const descriptor = path.join(receipt.creation.staged.destination, 'system.json');
    const original = await readFile(descriptor);
    const identity = { target: 'ui', systemId: input.slug, oid: receipt.oid };
    const release = { ...identity, action: 'abandon', expectedHead: receipt.oid, leavePublishedSeed: true };
    const edited = await http.request(externalIntegrationApi.publications, 'POST', release);
    expect(edited.status, edited.body).toBe(409);

    delete receipt.creation.staged;
    await writeFile(filename, JSON.stringify(receipt));
    expect((await http.request(externalIntegrationApi.publications, 'POST', { ...identity, action: 'reconcile' })).status).toBe(409);
    expect((await http.request(externalIntegrationApi.publications, 'POST', { ...release, leavePublishedSeed: undefined })).status).toBe(409);
    const abandoned = await http.request(externalIntegrationApi.publications, 'POST', release);
    expect(abandoned.status, abandoned.body).toBe(200);
    const remote = path.join(fixture.provider.directory, 'alpha/design-b.git');
    expect(await gitFixtureCommand(remote, 'rev-parse', 'main')).toBe(receipt.oid);
    expect(await readFile(descriptor)).toEqual(original);
    expect(await external.store.access({ action: 'readSystem', systemId: input.slug })).toBeNull();
    expect(await external.store.integration({ action: 'listSeedPins' })).toHaveLength(0);
    expect(await readdir(dir)).toEqual([expect.stringMatching(/\.abandoned$/u)]);
    expect((await http.request(externalIntegrationApi.publications, 'POST', release)).status).toBe(200);
  } finally { await http.close(); await fixture.close(); }
}, 45_000);

it('discards an uncommitted UI edit after the registered root is moved to an independent copy', async () => {
  const fixture = await gitCreationFixture();
  let http = await gitCreationHttp(fixture, 'local');
  try {
    const profile = result(await http.request(externalIntegrationApi.profiles, 'POST', importProfile), gitProfileSchema);
    const { systemId } = result(await http.request(systemsPath, 'POST', { name: 'UI edit root' }), importedSystem);
    if (!http.local) throw new Error('Missing local editor fixture');
    const root = http.local.workspace.designSystemRoot(systemId);
    const replacement = path.join(fixture.directory, 'independent-ui-root');
    await cp(root, replacement, { recursive: true });
    for (const [file, content] of uiPackageSeed('@helpra/ui')) await fixture.provider.advanceMain(20, 'kit/' + file, content);
    const repo = path.join(fixture.provider.directory, 'alpha/design-b.git');
    const oid = await gitFixtureCommand(repo, 'rev-parse', 'main');
    const edit = SystemUiLibraries.prototype.edit;
    const fault = vi.spyOn(SystemUiLibraries.prototype, 'edit').mockImplementationOnce(async function (this: SystemUiLibraries, ...args) {
      const integrate = this.store.integration.bind(this.store);
      const interrupted = vi.spyOn(this.store, 'integration').mockImplementation((command, ...rest) => command.action === 'finishUiEdit'
        ? Promise.reject(new Error('Interrupted UI edit finalization')) : integrate(command, ...rest));
      try { await edit.apply(this, args); }
      finally { interrupted.mockRestore(); }
    });
    const endpoint = uiLibraryPath(systemId);
    const selection = { ...separateRepo(profile.id), subdir: 'kit', expectedRemoteOid: oid, expectedVersion: 0 };
    try { expect((await http.request(endpoint, 'PUT', selection)).status).toBe(503); }
    finally { fault.mockRestore(); }
    expect((await readDesignSystem(http.local.workspace, systemId)).system.uiLibrary?.kind).toBe('git_ui_package');
    const moved = await http.request('/api/design-systems/' + systemId, 'PUT', { rootPath: replacement });
    expect(moved.status, moved.body).toBe(200);
    await http.close();
    http = await gitCreationHttp(fixture, 'local');
    if (!http.local) throw new Error('Missing restarted local editor fixture');
    const cleared = await http.request(endpoint, 'PUT', { mode: 'none', expectedVersion: 0 });
    expect(cleared.status, cleared.body).toBe(200);
    expect((await readDesignSystem(http.local.workspace, systemId)).system.uiLibrary).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(replacement, 'system.json'), 'utf8'))).not.toHaveProperty('uiLibrary');
    const { workspaceRoot } = http.local.workspace;
    await http.close();
    const store = await openLocalGitStore(workspaceRoot);
    try {
      expect(await store.integration({ action: 'readUiEdit', systemId })).toBeNull();
      expect(await store.integration({ action: 'readUiBinding', systemId })).toBeNull();
    } finally { await store.close(); }
  } finally { await http.close(); await fixture.close(); }
}, 45_000);
