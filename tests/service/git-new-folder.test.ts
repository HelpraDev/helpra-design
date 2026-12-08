import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  externalIntegrationApi, gitBindingViewSchema, gitImportPath, gitInitialSourceUrl, gitInitialStateSchema, gitProfileSchema,
} from '../../src/contracts/external-integrations.js';
import { createService } from '../../src/service/index.js';
import { errorCode, matchVersion, result } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { gitFixtureCommand } from '../fixtures/external-sync-git.js';
import { gitCreationFixture, importProfile, importRepository } from '../fixtures/git-creation.js';

const projectSchema = z.object({ workingCopyId: z.string(), contentRevision: z.string(), manifest: z.object({
  name: z.string(), canvases: z.array(z.string()), designSystemRef: z.object({ systemId: z.string() }),
}) });
const systemSchema = z.object({ systemId: z.string(), name: z.string(), available: z.boolean() });

it.each([
  { mode: 'local', projectPath: 'apps/marketing-site', systemPath: 'design/v2' },
  { mode: 'external', projectPath: 'apps/marketing-site', systemPath: 'design/v2' },
  { mode: 'local', projectPath: 'aaa-notes', systemPath: 'aaa-notes' },
  { mode: 'external', projectPath: 'aaa-notes', systemPath: 'aaa-notes' },
] as const)('seeds $projectPath and $systemPath and publishes verified snapshots in $mode', async ({ mode, projectPath, systemPath }) => {
  const git = await gitCreationFixture();
  let local: Awaited<ReturnType<typeof createService>> | undefined;
  let external: Awaited<ReturnType<typeof externalEditorFixture>> | undefined;
  try {
    if (mode === 'external') external = await externalEditorFixture({ integrationNetwork: git.provider.network });
    else local = await createService({ stateDir: path.join(git.directory, 'initial-source'), integrationNetwork: git.provider.network });
    const workspace = external?.editor.workspace ?? local?.workspace;
    if (!workspace) throw new Error('Missing test workspace');
    const session = await external?.session('admin');
    async function request(endpoint: string, body?: object, version?: number) {
      if (external && session) return external.raw(endpoint, {
        ...session.headers, ...(version === undefined ? {} : matchVersion(version)),
      }, body ? 'POST' : 'GET', body);
      const response = await fetch(local!.controlOrigin + endpoint, {
        method: body ? 'POST' : 'GET',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const bodyText = await response.text();
      return { status: response.status, body: bodyText, bytes: Buffer.from(bodyText), headers: {} };
    }
    const profile = result(await request(externalIntegrationApi.profiles, importProfile), gitProfileSchema);
    const base = { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'main' };
    const systemInput = { kind: 'system', name: 'Product system', source: { ...base, branch: 'next/release', subdir: systemPath } };
    const creatingSystem = await request(gitImportPath, systemInput);
    expect(creatingSystem.status, creatingSystem.body).toBe(201);
    const system = result(creatingSystem, systemSchema);
    expect(system).toMatchObject({ name: systemInput.name, available: true });
    const systemSync = gitInitialSourceUrl('system', system.systemId);
    const initial = { sync: 'saved', expectedRemoteOid: git.head, lastCommitOid: null };
    expect(result(await request(systemSync), gitInitialStateSchema)).toEqual(initial);
    if (external) {
      const designer = await external.session('designer');
      expect((await external.raw(systemSync, designer.headers, 'POST', { action: 'push' })).status).toBe(403);
      expect((await external.raw(systemSync, session!.headers, 'POST', { action: 'push' }, true)).status).toBeGreaterThanOrEqual(400);
    }
    expect(result(await request(systemSync, { action: 'pull' }), gitInitialStateSchema)).toEqual(initial);
    const publishedSystem = result(await request(systemSync, { action: 'push' }), gitInitialStateSchema);
    expect(publishedSystem).toMatchObject({ sync: 'synced' });
    expect(result(await request(systemSync, { action: 'pull' }), gitInitialStateSchema)).toEqual(publishedSystem);
    const bare = path.join(git.provider.directory, importRepository + '.git');
    expect(JSON.parse(await gitFixtureCommand(bare, 'show', `next/release:${systemPath}/system.json`)))
      .toMatchObject({ id: system.systemId, name: system.name });
    expect(await gitFixtureCommand(bare, 'show', 'next/release:aaa-notes/README.md')).toBe('Repository documentation');

    const projectInput = { kind: 'project', name: 'Marketing site', designSystemId: system.systemId,
      source: { ...base, subdir: projectPath } };
    const creatingProject = await request(gitImportPath, projectInput);
    expect(creatingProject.status, creatingProject.body).toBe(201);
    const project = result(creatingProject, projectSchema);
    expect(project.manifest.canvases).toHaveLength(1);
    expect(project.manifest.designSystemRef.systemId).toBe(system.systemId);
    const projectDir = path.join(workspace.workspaceRoot, 'projects');
    const staged = await readdir(projectDir);
    expect(errorCode(await request(gitImportPath, { ...projectInput, name: 'Overlap',
      source: { ...base, subdir: projectPath + '/next' } }))).toBe('git_binding_overlap_conflict');
    expect(errorCode(await request(gitImportPath, { ...projectInput, name: 'File used as a folder',
      source: { ...base, subdir: 'aaa-notes/README.md/next' } }))).toBe('git_source_paths');
    expect(await readdir(projectDir)).toEqual(staged);
    for (const subdir of ['/apps', '../apps', 'apps/.git/hidden', 'apps/bad\nname']) {
      for (const input of [projectInput, systemInput]) {
        expect((await request(gitImportPath, { ...input, source: { ...input.source, subdir } })).status).toBe(400);
      }
    }
    if (external) {
      const { projectKey } = (await external.store.access({ action: 'listTargets', userId: external.memberIds.admin }))
        .find(target => target.workingCopyId === project.workingCopyId) ?? { projectKey: 'unknown' };
      const endpoint = externalIntegrationApi.binding(projectKey);
      const state = () => request(endpoint).then(response => result(response, gitBindingViewSchema));
      const binding = await state();
      expect(binding.binding).toMatchObject({ ...initial, initialCreate: true });
      const call = (action: string) => request(endpoint + '/' + action, { expectedRevision: project.contentRevision }, binding.version);
      const before = await call('pull');
      expect(before.status, before.body).toBe(200);
      const pushed = await call('publish');
      expect(pushed.status, pushed.body).toBe(200);
      await vi.waitFor(async () => expect((await state()).binding?.sync).toBe('synced'), { timeout: 15_000 });
      const after = await call('pull');
      expect(after.status, after.body).toBe(200);
    } else {
      const endpoint = gitInitialSourceUrl('project', project.workingCopyId);
      expect(result(await request(endpoint, { action: 'pull' }), gitInitialStateSchema)).toEqual(initial);
      const pushed = result(await request(endpoint, { action: 'push' }), gitInitialStateSchema);
      expect(pushed.sync).toBe('synced');
      expect(result(await request(endpoint, { action: 'pull' }), gitInitialStateSchema)).toEqual(pushed);
    }
    expect(JSON.parse(await gitFixtureCommand(bare, 'show', `main:${projectPath}/design.manifest.json`)))
      .toMatchObject({ name: project.manifest.name, designSystemRef: { systemId: system.systemId } });
    expect(await gitFixtureCommand(bare, 'show', 'main:aaa-notes/README.md')).toBe('Repository documentation');
  } finally {
    try { await external?.close(); await local?.close(); } finally { await git.close(); }
  }
});

it('can seed a manifest at the root of an empty committed tree', async () => {
  const git = await gitCreationFixture();
  try {
    const bare = path.join(git.provider.directory, importRepository + '.git');
    const empty = await gitFixtureCommand(bare, 'rev-parse', 'main^');
    await gitFixtureCommand(bare, 'branch', 'empty-root', empty);
    const fixture = await externalEditorFixture({ integrationNetwork: git.provider.network });
    try {
      const { headers } = await fixture.session('admin');
      const profile = result(await fixture.raw(externalIntegrationApi.profiles, headers, 'POST', importProfile), gitProfileSchema);
      const system = result(await fixture.raw(gitImportPath, headers, 'POST', {
        kind: 'system', name: 'Root system',
        source: { profileId: profile.id, repositoryId: '10', repositoryPath: importRepository, branch: 'empty-root', subdir: '' },
      }), systemSchema);
      const state = result(await fixture.raw(gitInitialSourceUrl('system', system.systemId), headers, 'POST', { action: 'push' }), gitInitialStateSchema);
      expect(state.lastCommitOid).not.toBe(empty);
      expect(await gitFixtureCommand(bare, 'rev-parse', 'empty-root^')).toBe(empty);
      expect(JSON.parse(await gitFixtureCommand(bare, 'show', 'empty-root:system.json'))).toMatchObject({ id: system.systemId });
    } finally { await fixture.close(); }
  } finally { await git.close(); }
});
