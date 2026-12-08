import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DesignError } from '../../src/contracts/design-error.js';
import { accountPageSchema, candidateSchema, externalRolesSchema, projectAccessRowSchema, projectMemberSchema } from '../../src/contracts/external-account.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import * as memberCounts from '../../src/service/external/project-member-count.js';
import { projectStore } from '../../src/service/external/project-store.js';
import { accept, adminPath, errorCode, issue, matchVersion, result } from '../fixtures/external-account.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';

let fixture: ExternalEditorFixture;
const foundCandidates = accountPageSchema(candidateSchema);
const memberPage = accountPageSchema(projectMemberSchema);
const projectsPage = accountPageSchema(projectAccessRowSchema);
const savedMembership = z.strictObject({ version: z.number().int().positive().nullable(), memberCount: z.number().int().nonnegative() });
const queuedRole = { roleId: 'queued-role', name: 'Queued role', permissions: [] };
let fence: { entered(): void; release: Promise<void> } | undefined;
let watched: { path: string; received(): void; closed(): void } | undefined;

beforeAll(async () => {
  fixture = await externalEditorFixture({
    beforeEditor(store) {
      const account = store.account;
      store.account = input => {
        if (input.action === 'projectMemberCounts') throw new DesignError('external_store_unavailable', 'Separate count read unavailable.');
        return account(input);
      };
      const access = store.access;
      store.access = async input => {
        if (fence && input.action === 'saveRole' && 'roleId' in input && input.roleId === queuedRole.roleId) {
          fence.entered();
          await fence.release;
        }
        return access(input);
      };
    },
    observeControlRequest(request, response) {
      if (watched && request.url === watched.path && request.method === 'PUT') {
        request.once('end', watched.received);
        response.once('close', watched.closed);
      }
    },
  });
});
afterAll(async () => { await fixture?.close(); });

async function useEmptyProject(owner: Awaited<ReturnType<ExternalEditorFixture['session']>>['headers'], name: string) {
  const created = await fixture.success('design_create_project', { name, operationId: randomUUID() }, owner);
  const row = result(await fixture.raw(`${adminPath}/projects`, owner), projectsPage).items
    .find(project => project.workingCopyId === created.workingCopyId);
  if (!row) throw new Error('Expected the newly created project in Project access.');
  return row;
}

function database(): DatabaseSync {
  return new DatabaseSync(join(fixture.stateDir, externalStateFiles.database));
}

function membershipState(db: DatabaseSync, projectKey: string, userId: string) {
  return {
    member: db.prepare('SELECT * FROM project_members WHERE project_key = ? AND user_id = ?').get(projectKey, userId),
    project: db.prepare('SELECT acl_version FROM projects WHERE project_key = ?').get(projectKey),
    events: db.prepare("SELECT * FROM project_events WHERE entity_kind = 'membership' AND entity_id = ? ORDER BY rowid").all(`${projectKey}:${userId}`),
  };
}

function latch() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it('returns the active count for add, update and delete when separate count reads fail', async () => {
  const owner = (await fixture.session('admin')).headers;
  const row = await useEmptyProject(owner, 'Admins-only project');
  expect(row.memberCount).toBe(0);
  const unused = { roleId: 'retired-qa', name: 'Retired QA', permissions: [] };
  expect((await fixture.raw(`${adminPath}/roles`, owner, 'POST', unused)).status).toBe(201);
  const roles = result(await fixture.raw(`${adminPath}/roles/${unused.roleId}`, { ...owner, ...matchVersion(1) }, 'DELETE'), externalRolesSchema);
  expect(roles.roles.some(role => role.roleId === unused.roleId)).toBe(false);
  using db = database();
  // Keep historical assignments to disabled accounts to exercise the active-only count.
  for (const userId of [fixture.memberIds.client, fixture.memberIds.developer]) {
    db.prepare("INSERT INTO project_members (project_key, user_id, joined_role) VALUES (?, ?, 'designer')").run(row.projectKey, userId);
    db.prepare("UPDATE users SET state = 'disabled' WHERE id = ?").run(userId);
  }
  expect(db.prepare('SELECT acl_version FROM projects WHERE project_key = ?').get(row.projectKey)).toEqual({ acl_version: 3 });
  const project = `${adminPath}/projects/${row.projectKey}`;
  const list = async () => result(await fixture.raw(`${project}/members`, owner), memberPage).items;
  expect(await list()).toEqual([]);

  const joined = [];
  for (const { defaultRole, overrideRole } of [
    { defaultRole: 'designer', overrideRole: null },
    { defaultRole: 'approval-reviewer', overrideRole: 'developer' },
  ]) {
    const invitation = await issue(fixture, owner, null, { globalRole: 'Member', defaultRole });
    const email = `${defaultRole}-invite@example.test`;
    const accepted = await accept(fixture, invitation.token, email);
    expect(accepted.status).toBe(201);
    const candidates = result(await fixture.raw(`${project}/candidates?q=${encodeURIComponent(email)}`, owner), foundCandidates).items;
    expect(candidates).toEqual([expect.objectContaining({ email, defaultRole })]);
    const [candidate] = candidates;
    if (!candidate) throw new Error('Expected the invite-registered user among the candidates.');
    const membership = `${project}/members/${candidate.id}`;
    const headers = { ...owner, 'If-None-Match': '*' };
    const added = await fixture.raw(membership, headers, 'PUT', { overrideRole });
    expect(result(added, savedMembership)).toEqual({ version: 1, memberCount: joined.length + 1 });
    const duplicate = await fixture.raw(membership, headers, 'PUT', { overrideRole });
    expect(duplicate.status).toBe(409);
    expect(errorCode(duplicate)).toBe('membership_conflict');
    joined.push({ id: candidate.id, joinedRole: defaultRole, overrideRole, version: 1 });
  }
  expect(await list()).toEqual(expect.arrayContaining(joined.map(member => expect.objectContaining(member))));

  const custom = joined.find(member => member.joinedRole === 'approval-reviewer');
  if (!custom) throw new Error('Expected an assigned member with a custom role.');
  const membership = `${project}/members/${custom.id}`;
  const restored = await fixture.raw(membership, { ...owner, ...matchVersion(1) }, 'PUT', { overrideRole: null });
  expect(result(restored, savedMembership)).toEqual({ version: 2, memberCount: 2 });
  expect(await list()).toContainEqual(expect.objectContaining({ ...custom, overrideRole: null, version: 2 }));
  const removed = await fixture.raw(membership, { ...owner, ...matchVersion(2) }, 'DELETE');
  expect(result(removed, savedMembership)).toEqual({ version: null, memberCount: 1 });
  expect(await list()).toHaveLength(1);
  expect(db.prepare("SELECT action FROM project_events WHERE entity_kind = 'membership' AND entity_id = ? ORDER BY rowid")
    .all(`${row.projectKey}:${custom.id}`).map(event => event.action)).toEqual(['membership_assigned', 'membership_updated', 'membership_removed']);
});

it('accepts exactly the UUIDs returned by Project access and candidate reads', async () => {
  const owner = (await fixture.session('admin')).headers;
  const row = await useEmptyProject(owner, 'Existing uppercase project');
  const projectKey = row.projectKey.toUpperCase();
  const userId = randomUUID().toUpperCase();
  const email = 'uppercase-member@example.test';
  using db = database();
  db.prepare('INSERT INTO projects (project_key, name) VALUES (?, ?)').run(projectKey, row.name);
  db.prepare('UPDATE project_copies SET project_key = ? WHERE wc_id = ?').run(projectKey, row.workingCopyId);
  db.prepare(`INSERT INTO users (id, name, email_display, email_key, password_record, global_role, default_project_role, created_at)
    SELECT ?, ?, ?, ?, password_record, 'Member', 'designer', ? FROM users WHERE id = ?`)
    .run(userId, 'Existing member', email, email, Date.now(), fixture.memberIds.admin);
  const project = `${adminPath}/projects/${projectKey}`;
  const candidates = result(await fixture.raw(`${project}/candidates?q=${email}`, owner), foundCandidates).items;
  expect(candidates).toEqual([expect.objectContaining({ id: userId })]);
  const path = `${project}/members/${userId}`;
  const headers = { ...owner, 'If-None-Match': '*' };
  const body = { overrideRole: null };
  const unavailable = await Promise.all(['/projects/', '/members/'].map(segment =>
    fixture.raw(path.replace(segment, segment.toUpperCase()), headers, 'PUT', body)));
  for (const response of unavailable) {
    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe('missing_reference');
  }
  expect(result(await fixture.raw(path, headers, 'PUT', body), savedMembership))
    .toEqual({ version: 1, memberCount: 1 });
  expect(result(await fixture.raw(path, { ...owner, ...matchVersion(1) }, 'DELETE'), savedMembership))
    .toEqual({ version: null, memberCount: 0 });
});

it('rejects deletion from an archived project without changing membership, ACL or audit', async () => {
  const owner = (await fixture.session('admin')).headers;
  const { projectKey } = await useEmptyProject(owner, 'Archived project');
  const userId = fixture.memberIds.reviewer;
  const path = `${adminPath}/projects/${projectKey}/members/${userId}`;
  expect((await fixture.raw(path, { ...owner, 'If-None-Match': '*' }, 'PUT', { overrideRole: null })).status).toBe(200);
  expect(await fixture.store.access({ action: 'setLifecycle', projectKey, version: 1, lifecycle: 'archived', now: Date.now() })).toBe(true);
  using db = database();
  const before = membershipState(db, projectKey, userId);
  const response = await fixture.raw(path, { ...owner, ...matchVersion(1) }, 'DELETE');
  expect(membershipState(db, projectKey, userId)).toEqual(before);
  expect(response.status).toBe(404);
  expect(errorCode(response)).toBe('missing_reference');
});

it('rolls back the member, ACL version and audit when counting fails', async () => {
  const owner = (await fixture.session('admin')).headers;
  const { projectKey } = await useEmptyProject(owner, 'Project with failed count');
  const userId = fixture.memberIds.reviewer;
  using db = database();
  const before = membershipState(db, projectKey, userId);
  const count = vi.spyOn(memberCounts, 'countProjectMembers').mockImplementationOnce(connection => {
    expect(connection.isTransaction).toBe(true);
    expect(membershipState(connection, projectKey, userId)).toMatchObject({
      member: { version: 1 }, project: { acl_version: 2 }, events: [{ action: 'membership_assigned' }],
    });
    throw new Error('Count failed');
  });
  try {
    expect(() => projectStore(db, { action: 'setMembership', projectKey, userId, actorId: fixture.memberIds.admin,
      expectedVersion: null, overrideRole: null })).toThrow('Count failed');
    expect(membershipState(db, projectKey, userId)).toEqual(before);
  } finally { count.mockRestore(); }
});

it('does not commit a disconnected request waiting for the write fence', async () => {
  const owner = (await fixture.session('admin')).headers;
  const project = `${adminPath}/projects/${fixture.b.projectKey}`;
  const path = `${project}/members/${fixture.memberIds.reviewer}`;
  const entered = latch();
  const hold = latch();
  const received = latch();
  const closed = latch();
  fence = { entered: entered.release, release: hold.promise };
  watched = { path, received: received.release, closed: closed.release };
  const first = fixture.raw(`${adminPath}/roles`, owner, 'POST', queuedRole);
  const controller = new AbortController();
  try {
    await entered.promise;
    const interrupted = fixture.raw(path, { ...owner, 'If-None-Match': '*' }, 'PUT', { overrideRole: null }, false, controller.signal);
    const rejected = expect(interrupted).rejects.toMatchObject({ code: 'ABORT_ERR' });
    await received.promise;
    await setImmediate();
    controller.abort();
    await rejected;
    await closed.promise;
  } finally {
    controller.abort();
    hold.release();
    fence = undefined;
    watched = undefined;
    expect((await first).status).toBe(201);
  }
  // Drain the same write fence before checking both membership and audit.
  expect((await fixture.raw(`${adminPath}/roles/${queuedRole.roleId}`, { ...owner, ...matchVersion(1) }, 'DELETE')).status).toBe(200);
  const members = result(await fixture.raw(project + '/members', owner), memberPage).items;
  expect(members).not.toContainEqual(expect.objectContaining({ id: fixture.memberIds.reviewer }));
  using db = database();
  expect(db.prepare("SELECT 1 FROM project_events WHERE entity_kind = 'membership' AND entity_id = ?")
    .get(`${fixture.b.projectKey}:${fixture.memberIds.reviewer}`)).toBeUndefined();
});
