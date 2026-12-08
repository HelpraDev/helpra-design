import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { accountPageSchema, candidateSchema, externalRolesSchema, personSchema, permissions, projectAccessRowSchema, projectMemberSchema } from '../../src/contracts/external-account.js';
import { accept, adminPath, errorCode, issue, login, matchVersion, result, sessionHeaders } from '../fixtures/external-account.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';

let fixture: ExternalEditorFixture;
const people = adminPath + '/users';
const foundPeople = accountPageSchema(personSchema);
const foundCandidates = accountPageSchema(candidateSchema);
const memberPage = accountPageSchema(projectMemberSchema);
const roles = externalRolesSchema;
beforeAll(async () => { fixture = await externalEditorFixture({ candidateCount: 26 }); });
afterAll(async () => { await fixture?.close(); });

it('searches explicit eligible members with Unicode and pagination, preserves the role at assignment and resets overrides', async () => {
  const owner = await fixture.session('admin');
  const analyst = await fixture.session('reviewer');
  const project = `${adminPath}/projects/${fixture.b.projectKey}`;
  const query = new URLSearchParams({ q: 'САША' });
  const first = result(await fixture.raw(`${project}/candidates?${query}`, owner.headers), foundCandidates);
  expect(first.items).toHaveLength(25);
  expect(first.nextOffset).toBe(25);
  const second = result(await fixture.raw(`${project}/candidates?${query}&offset=25`, owner.headers), foundCandidates);
  expect(second.items.map(person => person.name)).toEqual(['Саша 26']);
  expect(second.nextOffset).toBeNull();
  expect(result(await fixture.raw(project + '/candidates', owner.headers), foundCandidates).items.some(person => person.id === fixture.memberIds.admin)).toBe(false);
  const pinned = await fixture.raw(adminPath + '/projects?project=' + fixture.b.projectKey, owner.headers);
  expect(result(pinned, accountPageSchema(projectAccessRowSchema)).items[0]?.projectKey).toBe(fixture.b.projectKey);
  expect((await fixture.raw(project + '/candidates', analyst.headers)).status).toBe(403);
  const catalog = await fixture.success('design_list_projects', {}, analyst.headers);
  expect(catalog.projects.map(row => row.workingCopyId)).toEqual([fixture.a.workingCopyId]);

  const membership = `${project}/members/${fixture.memberIds.reviewer}`;
  expect((await fixture.raw(membership, { ...owner.headers, 'If-None-Match': '*' }, 'PUT', { overrideRole: null })).status).toBe(200);
  expect((await fixture.capabilities(fixture.b.projectKey, analyst.headers)).role).toBe('client');
  expect((await fixture.raw(`${people}/${fixture.memberIds.reviewer}`, { ...owner.headers, ...matchVersion(1) }, 'PATCH',
    { globalRole: 'Member', defaultRole: 'designer' })).status).toBe(200);
  expect((await fixture.capabilities(fixture.b.projectKey, analyst.headers)).role).toBe('client');
  expect((await fixture.raw(membership, { ...owner.headers, ...matchVersion(1) }, 'PUT', { overrideRole: 'developer' })).status).toBe(200);
  expect((await fixture.capabilities(fixture.b.projectKey, analyst.headers)).role).toBe('developer');
  expect((await fixture.raw(membership, { ...owner.headers, ...matchVersion(1) }, 'PUT', { overrideRole: null })).status).toBe(409);
  expect((await fixture.raw(membership, { ...owner.headers, ...matchVersion(2) }, 'PUT', { overrideRole: null })).status).toBe(200);
  expect((await fixture.capabilities(fixture.b.projectKey, analyst.headers)).role).toBe('client');
  const listed = result(await fixture.raw(project + '/members', owner.headers), memberPage);
  expect(listed.items.find(person => person.id === fixture.memberIds.reviewer))
    .toMatchObject({ joinedRole: 'client', overrideRole: null, version: 3 });
  expect((await fixture.raw(membership, { ...owner.headers, ...matchVersion(3) }, 'DELETE')).status).toBe(200);
  expect((await fixture.raw(`/api/external/projects/${fixture.b.projectKey}/capabilities`, analyst.headers)).status).toBe(404);
  expect((await fixture.raw(membership, { ...owner.headers, 'If-None-Match': '*' }, 'PUT', { overrideRole: null })).status).toBe(200);
  expect((await fixture.capabilities(fixture.b.projectKey, analyst.headers)).role).toBe('designer');
});

it('edits the seven permissions, keeps Admin and preset identities fixed, and retires unused custom roles', async () => {
  const owner = (await fixture.session('admin')).headers;
  const path = adminPath + '/roles';
  const body = { roleId: 'studio', name: 'Студия', description: 'Проверяет макеты', permissions: [...permissions] };
  const created = result(await fixture.raw(path, owner, 'POST', body), roles);
  expect(created.adminCount).toBe(1);
  const inserted = created.roles.find(role => role.roleId === body.roleId);
  expect(inserted).toEqual(expect.objectContaining({ name: body.name, description: body.description, memberCount: 0,
    permissions: expect.arrayContaining(permissions), isSystem: false, version: 1 }));
  const pending = await issue(fixture, owner, null, { globalRole: 'Member', defaultRole: 'studio' });
  const retired = await fixture.raw(path + '/studio', { ...owner, ...matchVersion(1) }, 'DELETE');
  expect(errorCode(retired)).toBe('role_conflict');
  expect((await fixture.raw(adminPath + '/invitations/' + pending.invitation.id, { ...owner, ...matchVersion(1) }, 'DELETE', {})).status).toBe(200);
  const edit = { name: 'Studio lead', permissions: ['comments.read'] };
  expect(result(await fixture.raw(path + '/studio', { ...owner, ...matchVersion(1) }, 'PATCH', edit), roles).roles)
    .toContainEqual(expect.objectContaining({ name: edit.name, description: body.description, permissions: edit.permissions, version: 2 }));
  expect(result(await fixture.raw(path + '/studio', { ...owner, ...matchVersion(2) }, 'DELETE'), roles).roles)
    .not.toContainEqual(expect.objectContaining({ roleId: 'studio' }));
  for (const base of ['designer', 'client', 'developer']) {
    const changed = result(await fixture.raw(path + '/' + base, { ...owner, ...matchVersion(1) }, 'PATCH', edit), roles).roles.find(role => role.roleId === base);
    expect(changed).toMatchObject({ isSystem: true, permissions: edit.permissions, version: 2 });
    expect(changed?.name).not.toBe(edit.name);
    expect((await fixture.raw(path + '/' + base, { ...owner, ...matchVersion(2) }, 'DELETE')).status).toBe(409);
  }
  expect((await fixture.raw(path + '/admin', { ...owner, ...matchVersion(1) }, 'PATCH', edit)).status).toBe(403);
  expect((await fixture.raw(path + '/admin', { ...owner, ...matchVersion(1) }, 'DELETE')).status).toBe(403);
});

it('clears project memberships on promotion and atomically assigns only selected projects on demotion', async () => {
  const owner = (await fixture.session('admin')).headers;
  const client = (await fixture.session('client')).headers;
  const userId = fixture.memberIds.client;
  const email = fixtureEmail('client');
  const change = (version: number, body: object) => fixture.raw(people + '/' + userId, { ...owner, ...matchVersion(version) }, 'PATCH', body);
  expect((await fixture.success('design_list_projects', {}, client)).projects.map(project => project.workingCopyId))
    .toEqual([fixture.a.workingCopyId]);
  expect((await change(1, { globalRole: 'Admin', defaultRole: null })).status).toBe(200);
  expect((await fixture.raw('/api/identity', client)).status).toBe(401);
  const promoted = sessionHeaders(fixture, await login(fixture, email), false);
  expect((await fixture.success('design_list_projects', {}, promoted)).projects).toHaveLength(2);
  expect(result(await fixture.raw(`${adminPath}/projects/${fixture.a.projectKey}/members`, owner), memberPage).items)
    .not.toContainEqual(expect.objectContaining({ id: userId }));
  expect((await change(2, { globalRole: 'Member', defaultRole: 'designer', projectKeys: [fixture.b.projectKey, randomUUID()] })).status)
    .toBe(409);
  expect((await fixture.success('design_list_projects', {}, promoted)).projects).toHaveLength(2);
  expect((await change(2, { globalRole: 'Member', defaultRole: 'designer', projectKeys: [fixture.b.projectKey] })).status).toBe(200);
  expect((await fixture.raw('/api/identity', promoted)).status).toBe(401);
  const demoted = sessionHeaders(fixture, await login(fixture, email), false);
  expect((await fixture.success('design_list_projects', {}, demoted)).projects.map(project => project.workingCopyId))
    .toEqual([fixture.b.workingCopyId]);
  expect((await fixture.capabilities(fixture.b.projectKey, demoted)).role).toBe('designer');
});

it('keeps one active Admin when two try to demote or disable themselves and revokes the losing role’s sessions', async () => {
  const original = (await fixture.session('admin')).headers;
  const { token } = await issue(fixture, original, null, { globalRole: 'Admin', defaultRole: null });
  const second = sessionHeaders(fixture, await accept(fixture, token, 'other-admin@example.test', 'Other Admin'));
  const before = result(await fixture.raw(people, original), foundPeople).items.filter(person => person.globalRole === 'Admin');
  expect(before).toHaveLength(2);
  const added = before.find(person => person.id !== fixture.memberIds.admin);
  if (!added) throw new Error('Expected second Admin.');
  const targets = [
    { url: `${people}/${fixture.memberIds.admin}`, headers: original, method: 'PATCH', input: { globalRole: 'Member', defaultRole: 'developer' } },
    { url: `${people}/${added.id}`, headers: second, method: 'DELETE', input: {} },
  ];
  const responses = await Promise.all(targets.map(row => fixture.raw(row.url, { ...row.headers, ...matchVersion(1) }, row.method, row.input)));
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  const surviving = responses[0]?.status === 409 ? original : second;
  const revoked = surviving === original ? second : original;
  const failure = responses.find(response => response.status === 409);
  expect(failure && errorCode(failure)).toBe('last_admin_conflict');
  expect((await fixture.raw('/api/identity', revoked)).status).toBe(401);
  const active = result(await fixture.raw(people, surviving), foundPeople).items.filter(person => person.globalRole === 'Admin');
  expect(active).toHaveLength(1);
  const employee = await fixture.session('developer');
  expect((await fixture.raw(`${people}/${fixture.memberIds.developer}`, { ...surviving, ...matchVersion(1) }, 'DELETE', {})).status).toBe(200);
  expect((await fixture.raw('/api/identity', employee.headers)).status).toBe(401);
  expect(result(await fixture.raw(people, surviving), foundPeople).items).not.toContainEqual(expect.objectContaining({ id: fixture.memberIds.developer }));
});
