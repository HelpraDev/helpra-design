import { randomUUID } from 'node:crypto';
import { cp, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { externalIntegrationApi, gitBindingViewSchema, gitImportPath, gitImportSystemRequired, gitProfileSchema, gitProfilesSchema } from '../../src/contracts/external-integrations.js';
import { createService } from '../../src/service/index.js';
import { logGitImportFailure } from '../../src/service/git-import-log.js';
import { GitRemote } from '../../src/service/external/git/remote-ref.js';
import { initialTopologyOperation } from '../../src/service/external/git/import-baseline.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { beginImport } from '../../src/service/external/integrations/import-journal.js';
import { GitIntegrations } from '../../src/service/external/integrations/git-service.js';
import { createDemoProject } from '../../src/project/demo.js';
import { errorCode, matchVersion, result } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { gitCreationFixture, importProfile, importRepository, importSystemId } from '../fixtures/git-creation.js';

let git: Awaited<ReturnType<typeof gitCreationFixture>>;
const projectResult = z.object({ workingCopyId: z.string(), manifest: z.object({
  name: z.string(), canvases: z.array(z.string()), designSystemRef: z.object({ systemId: z.string() }).optional(),
}) });
const systemResult = z.object({ name: z.string(), systemId: z.string(), available: z.boolean() });
const source = (profileId: string, subdir: string) => ({
  profileId, repositoryId: '10', repositoryPath: importRepository, branch: 'main', subdir,
});

beforeAll(async () => { git = await gitCreationFixture(); });
afterAll(async () => { await git?.close(); });

it('keeps the external import response open during a fetch longer than the transport idle timeout', async () => {
  const fixture = await externalEditorFixture({ integrationNetwork: git.provider.network });
  const resolve = GitIntegrations.prototype.resolveImport;
  const slow = vi.spyOn(GitIntegrations.prototype, 'resolveImport').mockImplementationOnce(async function (this: GitIntegrations, ...args) {
    await delay(16_000);
    return resolve.apply(this, args);
  });
  try {
    const { headers } = await fixture.session('admin');
    const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const response = await fixture.raw(gitImportPath, headers, 'POST', {
      kind: 'system', name: 'Slow system', source: source(profile.id, 'designs/system'),
    });
    expect(response.status, response.body).toBe(201);
  } finally { slow.mockRestore(); await fixture.close(); }
}, 35_000);

it('limits import stderr to known codes even if the request or exception contains credentials', () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const detail = 'fixture-private-value';
    const request = { method: 'POST', url: gitImportPath + '?private=' + detail };
    const failure = Object.assign(new Error(detail), { code: 'ENOSPC' });
    logGitImportFailure(request, 503, detail, failure);
    logGitImportFailure({ ...request, method: 'GET' }, 503, detail, failure);
    expect(output.mock.calls).toEqual([[JSON.stringify({ event: 'git_import_failed', status: 503, code: 'other', cause: 'ENOSPC' })]]);
  } finally { output.mockRestore(); }
});

it('imports a linked catalog without a registered system when the admin selects No design system', async () => {
  const remote = await gitCreationFixture();
  const fixture = await externalEditorFixture({ integrationNetwork: remote.provider.network });
  try {
    const bare = path.join(remote.provider.directory, importRepository + '.git');
    const subdir = 'designs/project';
    const file = (name: string) => gitFixtureCommand(bare, 'show', 'main:' + subdir + '/' + name).then(JSON.parse);
    await remote.provider.advanceMain(10, subdir + '/design.json', JSON.stringify({
      ...await file('design.json'), designSystemRef: { systemId: importSystemId },
    }));
    const oid = await remote.provider.advanceMain(10, subdir + '/design.lock.json', JSON.stringify({
      ...await file('design.lock.json'), designSystem: { systemId: importSystemId, commitSha: remote.head, treeSha256: 'a'.repeat(64) },
    }));
    await gitFixtureCommand(bare, 'branch', 'studio/works', oid);
    const { headers } = await fixture.session('admin');
    const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const parent = await fixture.raw(externalIntegrationApi.binding(fixture.a.projectKey), { ...headers, ...matchVersion(1) },
      'PUT', source(profile.id, 'designs'));
    expect(parent.status, parent.body).toBe(200);
    const input = { kind: 'project', name: 'Works', requestId: randomUUID(), designSystemId: null,
      source: { ...source(profile.id, subdir), branch: 'studio/works' } };
    const response = await fixture.raw(gitImportPath, headers, 'POST', input);
    expect(response.status, response.body).toBe(201);
    const project = result(response, projectResult.extend({ contentRevision: z.string() }));
    expect(project.manifest.designSystemRef).toBeUndefined();
    const lock = await fixture.editor.workspace.readFile(project.workingCopyId, 'design.lock.json');
    expect(JSON.parse(lock.content)).not.toHaveProperty('designSystem');
    const target = (await fixture.store.access({ action: 'listTargets', userId: fixture.memberIds.admin }))
      .find(row => row.workingCopyId === project.workingCopyId);
    if (!target) throw new Error('Imported working copy is missing');
    const binding = externalIntegrationApi.binding(target.projectKey);
    const version = result(await fixture.raw(binding, headers), gitBindingViewSchema).version;
    const pull = await fixture.raw(binding + '/pull', { ...headers, ...matchVersion(version) }, 'POST', { expectedRevision: project.contentRevision });
    expect(pull.status, pull.body).toBe(200);
    expect(result(await fixture.raw(gitImportPath, headers, 'POST', input), projectResult).workingCopyId).toBe(project.workingCopyId);
    expect(JSON.parse(await gitFixtureCommand(bare, 'show', 'studio/works:' + subdir + '/design.json')).designSystemRef.systemId).toBe(importSystemId);
    await remote.provider.advanceMain(10, subdir + '/src/linked.css', '@import "../design-system/required.css";');
    await gitFixtureCommand(bare, 'branch', 'studio/linked', 'main');
    const linked = { ...input, requestId: randomUUID(), name: 'Linked', source: { ...input.source, branch: 'studio/linked' } };
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rejected = await fixture.raw(gitImportPath, headers, 'POST', linked);
      expect(rejected.status).toBe(404);
      expect(JSON.parse(rejected.body).error).toEqual(gitImportSystemRequired);
      expect(output.mock.calls).toEqual([[JSON.stringify({ event: 'git_import_failed', status: 404, code: gitImportSystemRequired.code })]]);
      expect((await fixture.editor.workspace.listWorkingCopies()).some(copy => copy.name === linked.name)).toBe(false);
    } finally { output.mockRestore(); }
  } finally { await fixture.close(); await remote.close(); }
});

it('opens the bound project and design system in external mode, with an atomic binding and rollback on overlap', async () => {
  const fixture = await externalEditorFixture({ integrationNetwork: git.provider.network });
  try {
    const { headers } = await fixture.session('admin');
    const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const system = { kind: 'system', name: 'Imported system', source: source(profile.id, 'designs/system') };
    expect((await fixture.raw(gitImportPath, (await fixture.session('designer')).headers, 'POST', system)).status).toBe(403);
    expect((await fixture.raw(gitImportPath, { ...headers, 'X-CSRF-Token': undefined }, 'POST', system)).status).toBe(403);
    expect((await fixture.raw(gitImportPath, headers, 'POST', system, true)).status).toBeGreaterThanOrEqual(400);
    const savedSystem = result(await fixture.raw(gitImportPath, headers, 'POST', system), systemResult);
    expect(savedSystem).toEqual({ name: system.name, systemId: importSystemId, available: true });
    expect(await fixture.success('design_list_ds_docs', { systemId: savedSystem.systemId }, headers)).toHaveProperty('contentRevision');
    const project = { kind: 'project', name: 'Imported project', source: source(profile.id, 'designs/project'), designSystemId: savedSystem.systemId };
    const saved = result(await fixture.raw(gitImportPath, headers, 'POST', project), projectResult.extend({ contentRevision: z.string() }));
    expect(saved.manifest).toMatchObject({ name: project.name, designSystemRef: { systemId: importSystemId } });
    const { projectKey } = (await fixture.store.access({ action: 'listTargets', userId: fixture.memberIds.admin }))
      .find(target => target.workingCopyId === saved.workingCopyId) ?? { projectKey: 'unknown' };
    const endpoint = externalIntegrationApi.binding(projectKey);
    const binding = result(await fixture.raw(endpoint, headers), gitBindingViewSchema);
    expect(binding.binding).toMatchObject({ ...project.source, sync: 'synced', expectedRemoteOid: git.head, lastCommitOid: git.head });
    expect(await fixture.success('design_get_context', { workingCopyId: saved.workingCopyId, detail: 'summary' }, headers)).toHaveProperty('contentRevision');
    const pull = await fixture.raw(endpoint + '/pull', { ...headers, ...matchVersion(binding.version) }, 'POST', { expectedRevision: saved.contentRevision });
    expect(pull.status, pull.body).toBe(200);

    const before = await fixture.editor.workspace.listWorkingCopies();
    const projectsDir = path.join(fixture.editor.workspace.workspaceRoot, 'projects');
    const dirs = (await readdir(projectsDir)).sort();
    expect(errorCode(await fixture.raw(gitImportPath, headers, 'POST', { ...project, name: 'Duplicate binding' })))
      .toBe('git_binding_overlap_conflict');
    expect(errorCode(await fixture.raw(gitImportPath, headers, 'POST', {
      ...project, name: 'File used as a folder', source: source(profile.id, 'aaa-notes/README.md'),
    }))).toBe('git_source_paths');
    expect((await fixture.raw(gitImportPath, headers, 'POST', { ...system, source: { ...system.source, branch: 'missing-branch' } })).status).toBe(404);
    expect((await fixture.raw(gitImportPath, headers, 'POST', system)).status).toBe(409);
    expect(await fixture.editor.workspace.listWorkingCopies()).toEqual(before);
    expect((await readdir(projectsDir)).sort()).toEqual(dirs);
    expect((await fixture.store.integration({ action: 'readGitProfile', id: profile.id }))?.bindingCount).toBe(2);
  } finally { await fixture.close(); }
});

it('uses isolated encrypted profiles in local mode, rejects preview and agent requests and preserves both imports across restart', async () => {
  const stateDir = path.join(git.directory, 'local');
  const start = () => createService({ stateDir, integrationNetwork: git.provider.network });
  let service = await start();
  try {
    const request = async (route: string, body?: unknown) => {
      const response = await fetch(service.controlOrigin + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.text(), headers: {} };
    };
    expect(result(await request(externalIntegrationApi.profiles), gitProfilesSchema)).toEqual([]);
    const response = await request(externalIntegrationApi.profiles, importProfile);
    const profile = result(response, gitProfileSchema);
    expect(response.body).not.toContain(importProfile.secret);
    expect((await fetch(service.controlOrigin + externalIntegrationApi.profiles, {
      headers: { Authorization: 'Bearer ' + service.agentToken },
    })).status).toBe(403);
    expect((await fetch(service.controlOrigin + externalIntegrationApi.profiles, {
      headers: { Origin: service.previewOrigin },
    })).status).toBe(403);
    expect((await fetch(service.previewOrigin + externalIntegrationApi.profiles)).status).toBe(404);
    const system = result(await request(gitImportPath, { kind: 'system', name: 'Local system', source: source(profile.id, 'designs/system') }), systemResult);
    const project = result(await request(gitImportPath, { kind: 'project', name: 'Local project',
      source: { ...source(profile.id, ''), repositoryId: '20', repositoryPath: 'alpha/design-b' },
      designSystemId: system.systemId }), projectResult);
    await service.close();
    service = await start();
    expect(result(await request(externalIntegrationApi.profiles), gitProfilesSchema)[0]).toMatchObject({ id: profile.id, bindingCount: 2 });
    expect((await service.workspace.getProject(project.workingCopyId)).manifest).toMatchObject({ name: 'Local project', designSystemRef: { systemId: importSystemId } });
    expect((await service.workspace.listDesignSystems())[0]).toMatchObject({ name: system.name, systemId: system.systemId, available: true });
    const removed = await request('/api/operations/design_remove_project', { workingCopyId: project.workingCopyId });
    expect(removed.status, removed.body).toBe(200);
    expect(result(await request(externalIntegrationApi.profiles), gitProfilesSchema)[0]?.bindingCount).toBe(1);
    const again = result(await request(gitImportPath, { kind: 'project', name: 'Local project',
      source: { ...source(profile.id, ''), repositoryId: '20', repositoryPath: 'alpha/design-b' },
      designSystemId: system.systemId }), projectResult);
    expect(again.workingCopyId).not.toBe(project.workingCopyId);
    expect(result(await request(externalIntegrationApi.profiles), gitProfilesSchema)[0]?.bindingCount).toBe(2);
  } finally { await service.close(); }
});

it('commits the original baseline before queuing a missing canvas and accepts Pull both before and after the push', async () => {
  const fixture = await externalEditorFixture({ integrationNetwork: git.provider.network });
  const resumePush = git.provider.pausePush();
  try {
    const { headers } = await fixture.session('admin');
    const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const selection = { ...source(profile.id, 'designs/z-empty'), branch: 'next/release' };
    const saved = result(await fixture.raw(gitImportPath, headers, 'POST', {
      kind: 'project', name: 'Initialized through Git', source: selection,
    }), projectResult.extend({ contentRevision: z.string() }));
    expect(saved.manifest.canvases).toHaveLength(1);
    const { projectKey } = (await fixture.store.access({ action: 'listTargets', userId: fixture.memberIds.admin }))
      .find(target => target.workingCopyId === saved.workingCopyId) ?? { projectKey: 'unknown' };
    const endpoint = externalIntegrationApi.binding(projectKey);
    const status = async () => result(await fixture.raw(endpoint, headers), gitBindingViewSchema);
    const before = await status();
    expect(before.binding).toMatchObject({ lastCommitOid: git.head, pending: 1 });
    expect(before.binding?.sync).not.toBe('synced');
    const intent = await fixture.store.gitSync({ action: 'readIntent', projectKey, opId: initialTopologyOperation(projectKey) });
    expect(intent).toMatchObject({ state: 'applied', resultRevision: saved.contentRevision });
    expect(intent?.baseRevision).not.toBe(saved.contentRevision);
    const pull = () => fixture.raw(endpoint + '/pull', { ...headers, ...matchVersion(before.version) }, 'POST', { expectedRevision: saved.contentRevision });
    const original = await pull();
    expect(original.status, original.body).toBe(200);
    resumePush();
    await vi.waitFor(async () => expect((await status()).binding?.sync).toBe('synced'), { timeout: 15_000 });
    expect((await status()).binding?.lastCommitOid).not.toBe(git.head);
    const after = await pull();
    expect(after.status, after.body).toBe(200);
  } finally { resumePush(); await fixture.close(); }
});

it('shows imported systems using the profile and releases the binding only on purge', async () => {
  const fixture = await externalEditorFixture({ integrationNetwork: git.provider.network });
  try {
    const { headers } = await fixture.session('admin');
    const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const imported = result(await fixture.raw(gitImportPath, headers, 'POST', {
      kind: 'system', name: 'Profile usage fixture', source: source(profile.id, 'designs/system'),
    }), systemResult);
    const remove = () => fixture.raw(externalIntegrationApi.profiles + '/' + profile.id, { ...headers, ...matchVersion(profile.version) }, 'DELETE', {});
    const used = await remove();
    expect(used.status).toBe(409);
    expect(JSON.parse(used.body)).toMatchObject({ error: { details: {
      projects: [], systems: [{ systemId: imported.systemId, name: imported.name }], total: 1,
    } } });
    const { contentRevision } = await fixture.success('design_list_ds_docs', { systemId: imported.systemId }, headers);
    const archived = await fixture.success('design_archive_design_system', { systemId: imported.systemId, expectedRevision: contentRevision }, headers);
    expect((await remove()).status).toBe(409);
    const purge = { systemId: imported.systemId, archiveId: archived.archiveId };
    expect(await fixture.success('design_purge_design_system', purge, headers)).toMatchObject({ purged: true });
    expect((await remove()).status).toBe(200);
  } finally { await fixture.close(); }
});

it('cleans unpublished and partially registered imports at restart while keeping committed sources', async () => {
  const fixture = await externalEditorFixture({ integrationNetwork: git.provider.network });
  try {
    const { headers } = await fixture.session('admin');
    const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const imported = result(await fixture.raw(gitImportPath, headers, 'POST', {
      kind: 'system', name: 'Committed system', source: source(profile.id, 'designs/system'),
    }), systemResult);
    const root = fixture.editor.workspace.workspaceRoot;
    const beforePublish = await beginImport(root, 'project', randomUUID());
    await mkdir(beforePublish.candidate);
    await beforePublish.prepare({ kind: 'project' });
    const afterRegistration = await beginImport(root, 'project', randomUUID());
    await createDemoProject(afterRegistration.candidate);
    await afterRegistration.prepare({ kind: 'project' });
    const target = await afterRegistration.publish({ kind: 'project' });
    const stale = await fixture.editor.workspace.openProject({ rootPath: target });
    const afterRename = await beginImport(root, 'system', randomUUID());
    await cp(fixture.editor.workspace.designSystemRoot(imported.systemId), afterRename.candidate, { recursive: true });
    const orphanSystem = { kind: 'system', systemId: 'orphan-system' } as const;
    await afterRename.prepare(orphanSystem);
    const orphanTarget = await afterRename.publish(orphanSystem);
    const afterCommit = await beginImport(root, 'project', randomUUID());
    await createDemoProject(afterCommit.candidate);
    await afterCommit.prepare({ kind: 'project' });
    const committedTarget = await afterCommit.publish({ kind: 'project' });
    const copy = await fixture.editor.workspace.openProject({ rootPath: committedTarget });
    expect(await fixture.store.integration({ action: 'registerGitProject', importId: afterCommit.id, oid: git.head,
      profileVersion: profile.version, binding: { ...source(profile.id, ''), repositoryId: '20', repositoryPath: 'alpha/design-b' },
      workingCopyId: copy.workingCopyId, portableProjectId: copy.projectId, managedLocator: 'projects/git-' + afterCommit.id,
      name: copy.manifest.name, revision: copy.contentRevision, initializeTopology: false, importBaseline: [],
    })).toBe('saved');
    await fixture.restart();
    const login = await fixture.session('admin');
    await fixture.raw(externalIntegrationApi.profiles, login.headers);
    for (const directory of [target, orphanTarget, beforePublish.directory, afterRegistration.directory, afterRename.directory, afterCommit.directory]) {
      await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect((await fixture.editor.workspace.listWorkingCopies()).some(copy => copy.workingCopyId === stale.workingCopyId)).toBe(false);
    expect(fixture.editor.workspace.designSystemRoot(imported.systemId)).toBe(path.join(root, 'systems', imported.systemId));
    expect((await fixture.editor.workspace.getProject(copy.workingCopyId)).contentRevision).toBe(copy.contentRevision);
    const repeated = await fixture.raw(gitImportPath, login.headers, 'POST', {
      kind: 'project', name: 'Recovered import', source: source(profile.id, 'designs/project'),
    });
    expect(repeated.status, repeated.body).toBe(201);
  } finally { await fixture.close(); }
});

it('fetches only the selected commit and cleans scratch storage when the download budget is exhausted', async () => {
  const fixture = await externalEditorFixture({ integrationNetwork: git.provider.network });
  try {
    const { headers } = await fixture.session('admin');
    const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
    const scratch = path.join(fixture.directory, 'snapshot-test');
    await mkdir(scratch);
    const remote = new GitRemote(fixture.store, git.provider.network, scratch);
    const snapshot = source(profile.id, 'designs/project');
    await remote.useSnapshot(profile, snapshot, git.head, AbortSignal.timeout(15_000), async ref => {
      expect(await ref.git.text(['rev-parse', '--is-shallow-repository'])).toBe('true');
      expect(await ref.git.text(['rev-list', '--count', git.head])).toBe('1');
      expect(await ref.git.text(['tag', '--list'])).toBe('');
    });
    await expect(remote.useSnapshot(profile, snapshot, git.head, AbortSignal.timeout(15_000), async () => {
      throw new Error('Budget must fail before the snapshot is published');
    }, 4096)).rejects.toMatchObject({ code: 'git_import_budget' });
    expect(await readdir(scratch)).toEqual([]);
  } finally { await fixture.close(); }
});
