import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { challengeSchema, emailVerificationSchema, oldCodeResultSchema, profileSchema } from '../../src/contracts/external-account.js';
import { externalAuthStateSchema } from '../../src/contracts/external-auth.js';
import { browserSecret } from '../../src/service/external/csrf.js';
import { hashExternalPassword } from '../../src/service/external/passwords.js';
import { adminPath, anonymous, errorCode, login, matchVersion, profilePath, result, sessionHeaders, verifyPath } from '../fixtures/external-account.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMailFixture } from '../fixtures/external-mail.js';
import { admin } from '../fixtures/external-network.js';

const mail = externalMailFixture();
let fixture: ExternalEditorFixture;
const password = 'Заменённый пароль — 🔒 2026';
beforeAll(async () => { fixture = await externalEditorFixture({ mailSender: mail.sender }); });
afterAll(async () => { await fixture?.close(); });

it('updates only the signed-in profile, checks versions, and rotates the initiating browser on a password change', async () => {
  const a = await fixture.session('designer');
  const b = await fixture.session('designer');
  const agent = fixture.bearer('designer', 'http');
  const current = result(await fixture.raw(profilePath, a.headers), profileSchema);
  expect(current).toMatchObject({ name: 'designer', email: fixtureEmail('designer'), globalRole: 'Member' });
  expect((await fixture.raw(profilePath, agent.headers)).status).toBe(403);
  expect((await fixture.raw(profilePath + '?userId=' + fixture.memberIds.admin, a.headers)).status).toBe(404);
  const updated = await fixture.raw(profilePath, { ...a.headers, ...matchVersion(current.version) }, 'PATCH', { name: 'Ёлка 🔒' });
  expect(result(updated, profileSchema)).toMatchObject({ name: 'Ёлка 🔒', version: current.version + 1 });
  expect((await fixture.raw(profilePath, { ...a.headers, ...matchVersion(current.version) }, 'PATCH', { name: 'Stale' })).status).toBe(409);
  const headers = { ...a.headers, ...matchVersion(current.version + 1) };
  expect(errorCode(await fixture.raw(profilePath + '/password', headers, 'POST', { currentPassword: 'invalid current password', password }))).toBe('wrong_current_password');
  const change = await fixture.raw(profilePath + '/password', headers, 'POST', { currentPassword: admin.password, password });
  const rotated = sessionHeaders(fixture, change);
  expect(rotated.Cookie).not.toBe(a.headers.Cookie);
  expect(rotated['X-CSRF-Token']).not.toBe(a.headers['X-CSRF-Token']);
  for (const incoming of [a.headers, b.headers, agent.headers]) expect((await fixture.raw('/api/identity', incoming)).status).toBe(401);
  expect(result(await fixture.raw(profilePath, rotated), profileSchema).name).toBe('Ёлка 🔒');
  expect((await login(fixture, current.email, admin.password)).status).toBe(401);
  expect((await login(fixture, current.email, password)).status).toBe(200);
});

it('limits old-email code attempts, verifies a single link from another browser, and notifies the old email', async () => {
  const a = await fixture.session('client');
  const b = await fixture.session('client');
  const oldEmail = fixtureEmail('client');
  const newEmail = 'новый@пример.рф';
  const emailKey = 'новый@xn--e1afmkfd.xn--p1ai';
  const roleId = 'waiting-invite-role';
  const now = Date.now();
  expect(await fixture.store.access({ action: 'saveRole', roleId, name: 'Waiting invite', version: null,
    permissions: ['comments.read'], now })).toBe(true);
  const pendingToken = browserSecret();
  const pendingInvite = await fixture.store.account({ action: 'createInvitation', actorId: fixture.memberIds.admin, token: pendingToken,
    now, origin: fixture.controlOrigin, mailVersion: 88, role: { globalRole: 'Member', defaultRole: roleId },
    email: { display: newEmail, key: emailKey } });
  if (!pendingInvite) throw new Error('Missing pending invitation.');
  const deleteRole = () => fixture.store.access({ action: 'deleteRole', roleId, version: 1 });
  expect(await deleteRole()).toBe(false);
  const emailRoute = profilePath + '/email-change';
  const input = { currentPassword: admin.password, email: newEmail };
  const profileHeaders = { ...a.headers, ...matchVersion(1) };
  expect(errorCode(await fixture.raw(emailRoute, profileHeaders, 'POST', { ...input, email: admin.email }))).toBe('email_conflict');
  let challenge = result(await fixture.raw(emailRoute, profileHeaders, 'POST', input), challengeSchema);
  const firstCode = await vi.waitFor(() => {
    const message = mail.received('email_code', oldEmail);
    if (!message) throw new Error('Mail not delivered yet.');
    return message;
  });
  const codeRoute = emailRoute + '/verify-old';
  for (let remaining = 4; remaining >= 0; remaining--) {
    const wrong = firstCode.content === '123456' ? '654321' : '123456';
    const incorrect = result(await fixture.raw(codeRoute, { ...a.headers, ...matchVersion(challenge.version) }, 'POST', { challengeId: challenge.challengeId, code: wrong }), oldCodeResultSchema);
    expect(incorrect).toEqual({ status: 'incorrect', remaining, version: challenge.version + 1 });
    if (incorrect.status !== 'incorrect') throw new Error('Wrong code accepted.');
    challenge.version = incorrect.version;
  }
  expect(errorCode(await fixture.raw(codeRoute, { ...a.headers, ...matchVersion(challenge.version) }, 'POST', { challengeId: challenge.challengeId, code: firstCode.content }))).toBe('invalid_email_challenge');
  challenge = result(await fixture.raw(emailRoute, profileHeaders, 'POST', input), challengeSchema);
  const secondCode = await vi.waitFor(() => {
    const message = mail.received('email_code', oldEmail);
    if (!message || message.id === firstCode.id) throw new Error('Replacement mail not delivered yet.');
    return message;
  });
  const verified = await fixture.raw(codeRoute, { ...a.headers, ...matchVersion(challenge.version) }, 'POST', { challengeId: challenge.challengeId, code: secondCode.content });
  expect(result(verified, oldCodeResultSchema)).toEqual({ status: 'verified' });
  const link = await vi.waitFor(() => {
    const message = mail.received('email_link', newEmail);
    if (!message) throw new Error('Verification mail not delivered yet.');
    return new URL(message.content);
  });
  expect((await fixture.raw(link.pathname)).status).toBe(200);
  expect(result(await fixture.raw(profilePath, b.headers), profileSchema).email).toBe(oldEmail);
  const otherBrowser = await anonymous(fixture);
  const token = link.hash.slice(1);
  expect(result(await fixture.raw(verifyPath + '/inspect-new', otherBrowser, 'POST', { secret: token }), emailVerificationSchema)).toBe('change');
  const changed = await fixture.raw(verifyPath + '/confirm-new', otherBrowser, 'POST', { secret: token });
  expect(result(changed, externalAuthStateSchema.nullable())).toBeNull();
  expect(changed.headers['set-cookie']).toBeUndefined();
  const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'), { readOnly: true });
  try {
    expect(db.prepare('SELECT revoked_at, used_at FROM invitations WHERE id = ?').get(pendingInvite.id))
      .toEqual({ revoked_at: expect.any(Number), used_at: null });
    expect(db.prepare('SELECT state, envelope FROM mail_outbox WHERE subject_ref = ?').get(pendingInvite.id))
      .toEqual({ state: 'cancelled', envelope: null });
  } finally { db.close(); }
  expect(await deleteRole()).toBe(true);
  expect(errorCode(await fixture.raw(verifyPath + '/confirm-new', await anonymous(fixture), 'POST', { secret: token }))).toBe('invalid_email_link');
  for (const incoming of [a.headers, b.headers]) expect((await fixture.raw('/api/identity', incoming)).status).toBe(401);
  expect((await login(fixture, oldEmail)).status).toBe(401);
  const reentered = sessionHeaders(fixture, await login(fixture, newEmail), false);
  expect(result(await fixture.raw(profilePath, reentered), profileSchema).email).toBe(newEmail);
  await vi.waitFor(() => expect(mail.received('email_changed', oldEmail)).toBeDefined(), { timeout: 4000 });
});

it('checks email uniqueness again after both users complete the old-address proof', async () => {
  const email = 'shared-new-address@example.test';
  const route = profilePath + '/email-change';
  const begin = async (role: 'reviewer' | 'developer') => {
    const actor = await fixture.session(role);
    const change = result(await fixture.raw(route, { ...actor.headers, ...matchVersion(1) }, 'POST',
      { currentPassword: admin.password, email }), challengeSchema);
    const code = await vi.waitFor(() => {
      const message = mail.received('email_code', fixtureEmail(role));
      if (!message) throw new Error('Mail not delivered yet.');
      return message.content;
    });
    const verification = await fixture.raw(route + '/verify-old', { ...actor.headers, ...matchVersion(change.version) }, 'POST',
      { challengeId: change.challengeId, code });
    expect(result(verification, oldCodeResultSchema)).toEqual({ status: 'verified' });
    return actor;
  };
  await begin('reviewer');
  const firstLink = await vi.waitFor(() => {
    const message = mail.received('email_link', email);
    if (!message) throw new Error('Verification link not delivered yet.');
    return message;
  });
  const stillOld = await begin('developer');
  const secondLink = await vi.waitFor(() => {
    const message = mail.received('email_link', email);
    if (!message || message.id === firstLink.id) throw new Error('Second verification link not delivered yet.');
    return message;
  });
  const confirm = async (link: string) => fixture.raw(verifyPath + '/confirm-new', await anonymous(fixture), 'POST',
    { secret: new URL(link).hash.slice(1) });
  expect((await confirm(firstLink.content)).status).toBe(200);
  expect(errorCode(await confirm(secondLink.content))).toBe('invalid_email_link');
  expect(result(await fixture.raw(profilePath, stillOld.headers), profileSchema).email).toBe(fixtureEmail('developer'));
});

it('stores encrypted queued transport payloads, leases retries, and erases terminal payloads', async () => {
  const token = browserSecret();
  const now = Date.now();
  const invitation = await fixture.store.account({ action: 'createInvitation', actorId: fixture.memberIds.admin, token,
    now, origin: fixture.controlOrigin, mailVersion: 2, role: { globalRole: 'Member', defaultRole: 'developer' },
    email: { display: 'smtp@example.test', key: 'smtp@example.test' } });
  const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'), { readOnly: true });
  try {
    const row = () => db.prepare('SELECT envelope, state FROM mail_outbox WHERE subject_ref = ?').get(invitation?.id ?? '');
    expect(String(row()?.envelope)).not.toContain(token);
    expect(String(row()?.envelope)).not.toContain('/invite');
    const first = await fixture.store.account({ action: 'claimMail', transportVersion: 2, now });
    expect(first?.content).toBe(fixture.controlOrigin + '/invite#' + token);
    if (!first) throw new Error('Missing leased mail.');
    expect(await fixture.store.account({ action: 'claimMail', transportVersion: 2, now })).toBeNull();
    await fixture.store.account({ action: 'finishMail', now, id: first.id, attempt: first.attempt, result: 'retry' });
    const retried = await fixture.store.account({ action: 'claimMail', transportVersion: 2, now: now + 3000 });
    expect(retried).toMatchObject({ id: first.id, messageKey: first.messageKey, attempt: 2 });
    await fixture.store.account({ action: 'finishMail', now: now + 3000, id: first.id, attempt: 2, result: 'sent' });
    expect(row()).toMatchObject({ envelope: null, state: 'sent' });
  } finally { db.close(); }
});

it('requires fresh administrator proof for recovery, locks the old login, and protects the last Admin', async () => {
  const actor = await fixture.session('admin');
  const old = await fixture.session('developer');
  const path = `${adminPath}/users/${fixture.memberIds.developer}/recovery`;
  const headers = { ...actor.headers, ...matchVersion(1) };
  const details = { email: 'recovered@example.test', currentPassword: admin.password };
  expect(errorCode(await fixture.raw(path, headers, 'POST', { ...details, currentPassword: 'invalid current password' }))).toBe('wrong_current_password');
  const last = await fixture.raw(`${adminPath}/users/${fixture.memberIds.admin}/recovery`, headers, 'POST', details);
  expect(errorCode(last)).toBe('last_admin_conflict');
  const link = result(await fixture.raw(path, headers, 'POST', details), z.object({ url: z.url() }));
  expect((await fixture.raw('/api/identity', old.headers)).status).toBe(401);
  expect((await login(fixture, fixtureEmail('developer'))).status).toBe(401);
  const token = new URL(link.url).hash.slice(1);
  expect(result(await fixture.raw(verifyPath + '/inspect-new', await anonymous(fixture), 'POST', { secret: token }), emailVerificationSchema)).toBe('recovery');
  expect(errorCode(await fixture.raw(verifyPath + '/confirm-new', await anonymous(fixture), 'POST', { secret: token }))).toBe('invalid_email_link');
  const recovery = sessionHeaders(fixture, await fixture.raw(verifyPath + '/confirm-new', await anonymous(fixture), 'POST', { secret: token, password }));
  expect(result(await fixture.raw(profilePath, recovery), profileSchema).email).toBe(details.email);
  expect((await login(fixture, details.email, password)).status).toBe(200);
});

it('allows the local operator to recover the last Admin through the leased store', async () => {
  const signedIn = await fixture.session('admin');
  const passwordRecord = await hashExternalPassword(password);
  const email = { display: 'operator@example.test', key: 'operator@example.test' };
  expect(await fixture.store.account({ action: 'recoverAdminLocally', oldEmailKey: admin.email, email, passwordRecord, now: Date.now() })).toBe('saved');
  expect((await fixture.raw('/api/identity', signedIn.headers)).status).toBe(401);
  expect((await login(fixture, email.display, password)).status).toBe(200);
});
