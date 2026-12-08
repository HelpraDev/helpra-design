import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  externalIntegrationApi, gitBindingViewSchema, gitBranchPageSchema, gitProfileSchema, gitRepositoryPageSchema, type GitProvider,
} from '../../src/contracts/external-integrations.js';
import { errorCode, matchVersion, result } from '../fixtures/external-account.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { firstOid, gitOrigins, gitProviderFixture, gitTokens, nextOid, type GitlabScopeResponse } from '../fixtures/external-git-provider.js';

let fixture: ExternalEditorFixture;
let provider: Awaited<ReturnType<typeof gitProviderFixture>>;

beforeAll(async () => {
  provider = await gitProviderFixture();
  fixture = await externalEditorFixture({ integrationNetwork: provider.network });
});
afterAll(async () => { await fixture?.close(); await provider?.close(); });

it('checks for directory overlap atomically across profiles pointing to the same repository and branch', async () => {
  const admin = await fixture.session('admin');
  const { profiles, binding } = externalIntegrationApi;
  const profile = async (label: string, kind: GitProvider) => result(await fixture.raw(profiles, admin.headers, 'POST', {
    label, provider: kind, baseOrigin: gitOrigins[kind], secret: gitTokens[kind],
  }), gitProfileSchema);
  const github = await profile('Helpra', 'github');
  const duplicate = await profile('Additional GitHub token', 'github');
  const gitlab = await profile('Client Alpha', 'gitlab');
  const originalRevision = await fixture.editor.workspace.revision(fixture.a.workingCopyId);
  const repository = { repositoryPath: 'alpha/portal-design', repositoryId: '10' };
  const set = (key: string, version: number, profileId: string, branch: string, subdir: string) =>
    fixture.raw(binding(key), { ...admin.headers, ...matchVersion(version) }, 'PUT', { ...repository, profileId, branch, subdir });

  const rejected = await set(fixture.a.projectKey, 1, github.id, 'production', 'design');
  expect(errorCode(rejected)).toBe('git_branch_protected');
  expect(errorCode(await set(fixture.a.projectKey, 1, gitlab.id, 'viewer', 'design'))).toBe('git_read_only');
  expect(errorCode(await set(fixture.a.projectKey, 1, github.id, 'does-not-exist', 'design'))).toBe('git_target_not_found');
  expect((await set(fixture.a.projectKey, 1, github.id, 'main', 'design/../.git')).status).toBe(400);
  const bindings = await Promise.all([
    set(fixture.a.projectKey, 1, github.id, 'main', 'design'),
    set(fixture.b.projectKey, 1, duplicate.id, 'main', 'design/child'),
  ]);
  expect(bindings.map(entry => entry.status).sort()).toEqual([200, 409]);
  const conflict = bindings.find(entry => entry.status === 409);
  if (!conflict) throw new Error('Expected overlapping binding conflict.');
  expect(errorCode(conflict)).toBe('git_binding_overlap_conflict');

  const [winner, other, winningProfile] = bindings[0]?.status === 200
    ? [fixture.a, fixture.b, github] : [fixture.b, fixture.a, duplicate];
  const winnerPath = binding(winner.projectKey);
  const selected = result(await fixture.raw(winnerPath, admin.headers), gitBindingViewSchema);
  expect(selected).toMatchObject({ version: 2, binding: { expectedRemoteOid: firstOid, branch: 'main', sync: 'waiting' } });
  expect((await fixture.raw(winnerPath, (await fixture.session('designer')).headers)).status).toBe(403);

  const boundPath = profiles + '/' + winningProfile.id;
  const removed = await fixture.raw(boundPath, { ...admin.headers, ...matchVersion(winningProfile.version) }, 'DELETE', {});
  expect(removed.status).toBe(409);
  expect(removed.body).toContain(winner.projectKey);
  expect(errorCode(removed)).toBe('git_profile_in_use_conflict');
  const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'));
  try {
    expect(() => db.prepare('DELETE FROM git_profiles WHERE id = ?').run(winningProfile.id)).toThrow('FOREIGN KEY');
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }

  const sameBranch = result(await set(other.projectKey, 1, github.id, 'main', 'design-sibling'), gitBindingViewSchema);
  expect(sameBranch.binding?.subdir).toBe('design-sibling');
  expect(errorCode(await set(other.projectKey, sameBranch.version, github.id, 'main', ''))).toBe('git_binding_overlap_conflict');

  const branchPath = profiles + '/' + gitlab.id + '/branches?' + new URLSearchParams({ ...repository, page: '2' });
  expect(result(await fixture.raw(branchPath, admin.headers), gitBranchPageSchema)).toMatchObject({
    items: [{ name: 'next/release', oid: nextOid, permission: 'write' }], nextPage: null,
  });
  const upstream = result(await set(winner.projectKey, selected.version, gitlab.id, 'next/release', ''), gitBindingViewSchema);
  expect(upstream).toMatchObject({ version: 3, binding: { profileId: gitlab.id, expectedRemoteOid: nextOid, branch: 'next/release' } });
  expect((await set(winner.projectKey, 2, github.id, 'main', 'another')).status).toBe(409);
  const detached = result(await fixture.raw(winnerPath, { ...admin.headers, ...matchVersion(upstream.version) }, 'DELETE', {}), gitBindingViewSchema);
  expect(detached).toEqual({ version: 4, binding: null });
  expect((await fixture.raw(profiles + '/' + gitlab.id, { ...admin.headers, ...matchVersion(gitlab.version) }, 'DELETE', {})).status).toBe(200);
  expect(await fixture.editor.workspace.revision(fixture.a.workingCopyId)).toMatchObject({
    contentRevision: originalRevision.contentRevision, files: originalRevision.files,
  });
  expect(provider.traffic.every(request => request.method === 'GET')).toBe(true);
});

async function gitlabBinding(label: string, scopes: GitlabScopeResponse) {
  const { headers } = await fixture.session('admin');
  const { profiles, binding } = externalIntegrationApi;
  const secret = 'glpat-fixture-' + label;
  provider.gitlabToken(secret, scopes);
  const created = await fixture.raw(profiles, headers, 'POST', {
    label, provider: 'gitlab', baseOrigin: gitOrigins.gitlab, secret,
  });
  expect(created.status).toBe(201);
  const profile = result(created, gitProfileSchema);
  const profilePath = profiles + '/' + profile.id;
  const path = binding(fixture.a.projectKey);
  const repository = { repositoryPath: 'alpha/portal-design', repositoryId: '10' };
  return { secret, profile,
    branches: () => fixture.raw(profilePath + '/branches?' + new URLSearchParams(repository), headers),
    repositories: () => fixture.raw(profilePath + '/repositories', headers),
    verify: () => fixture.raw(profilePath + '/verify', { ...headers, ...matchVersion(profile.version) }, 'POST', {}),
    readBinding: async () => result(await fixture.raw(path, headers), gitBindingViewSchema),
    saveBinding: (version: number) => fixture.raw(path, { ...headers, ...matchVersion(version) }, 'PUT', {
      ...repository, profileId: profile.id, branch: 'next/release', subdir: label,
    }),
  };
}

it.each([
  ['read-api', ['read_api']], ['scope-endpoint-unauthorized', 401], ['scope-endpoint-forbidden', 403], ['scope-endpoint-unavailable', 404],
] as const)(
  'keeps GitLab %s read-only even when the account can push', async (label, scopes) => {
    const live = await gitlabBinding(label, scopes);
    expect(live.profile).toMatchObject({ verification: 'verified', tokenPermission: 'read' });
    expect(result(await live.repositories(), gitRepositoryPageSchema).items[0]).toMatchObject({ id: '10', permission: 'read' });
    expect(result(await live.branches(), gitBranchPageSchema).items[0]).toMatchObject({ name: 'main', permission: 'read' });
    const before = await live.readBinding();
    const denied = await live.saveBinding(before.version);
    expect(denied.status).toBe(403);
    expect(errorCode(denied)).toBe('gitlab_token_write_scope_required');
    expect(denied.body).toContain('write_repository');
    expect(denied.body).not.toContain(live.secret);
    expect(await live.readBinding()).toEqual(before);
  },
);

it.each([['api-scope', ['api']], ['repository-scope', ['read_api', 'write_repository']]] as const)(
  'allows GitLab %s and checks the current scope again at save', async (label, scopes) => {
    const live = await gitlabBinding(label, scopes);
    expect(live.profile.tokenPermission).toBe('write');
    expect(result(await live.branches(), gitBranchPageSchema).items[0]).toMatchObject({ name: 'main', permission: 'write' });
    const before = await live.readBinding();
    const saved = result(await live.saveBinding(before.version), gitBindingViewSchema);
    expect(saved.binding).toMatchObject({ profileId: live.profile.id, branch: 'next/release', sync: 'waiting' });

    provider.gitlabToken(live.secret, ['read_api']);
    const denied = await live.saveBinding(saved.version);
    expect(denied.status).toBe(403);
    expect(errorCode(denied)).toBe('gitlab_token_write_scope_required');
    expect(await live.readBinding()).toEqual(saved);
    expect(result(await live.verify(), gitProfileSchema)).toMatchObject({ verification: 'verified', tokenPermission: 'read' });
  },
);
