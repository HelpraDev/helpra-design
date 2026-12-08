import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { invitationIssuedSchema, invitationPageSchema, inviteDetailsSchema } from '../../src/contracts/external-account.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { browserSecret } from '../../src/service/external/csrf.js';
import { accept, adminPath, anonymous, errorCode, invitePath, issue, matchVersion, result, sessionHeaders } from '../fixtures/external-account.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMailFixture } from '../fixtures/external-mail.js';
import { admin } from '../fixtures/external-network.js';
import type { MailSender } from '../../src/service/external/mail-outbox.js';

let fixture: ExternalEditorFixture;
const invites = adminPath + '/invitations';
beforeAll(async () => { fixture = await externalEditorFixture(); });
afterAll(async () => { await fixture?.close(); });

describe('external invitations', () => {
  it('creates at most one active invitation for simultaneous requests to the same normalized email', async () => {
    const owner = await fixture.session('admin');
    const emails = ['Новый@ПРИМЕР.РФ', 'новый@xn--e1afmkfd.xn--p1ai'];
    const replies = await Promise.all(emails.map(email => fixture.raw(invites, owner.headers, 'POST',
      { globalRole: 'Member', defaultRole: 'designer', email })));
    expect(replies.map(reply => reply.status).sort()).toEqual([201, 409]);
    const rows = result(await fixture.raw(invites, owner.headers), invitationPageSchema).items;
    expect(rows.filter(item => emails.includes(item.email ?? ''))).toHaveLength(1);
  });

  it('revokes existing duplicates and cancels their queued and retrying jobs on acceptance', async () => {
    const owner = await fixture.session('admin');
    const now = Date.now();
    const target = 'legacy-duplicate@example.test';
    const accepted = await issue(fixture, owner.headers, target);
    const duplicates = await Promise.all(['queued-duplicate@example.test', 'retrying-duplicate@example.test'].map(async display => {
      const token = browserSecret();
      const invitation = await fixture.store.account({ action: 'createInvitation', actorId: fixture.memberIds.admin, token,
        now, origin: fixture.controlOrigin, mailVersion: 17, role: { globalRole: 'Member', defaultRole: 'designer' },
        email: { display, key: display } });
      if (!invitation) throw new Error('Could not seed duplicate invitation.');
      return { invitation, token };
    }));
    const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'));
    try {
      for (const { invitation } of duplicates) {
        db.prepare('UPDATE invitations SET bound_email_key = ?, bound_email_display = ? WHERE id = ?').run(target, target, invitation.id);
      }
      db.prepare("UPDATE mail_outbox SET last_error_code = 'delivery_retry' WHERE recipient = 'retrying-duplicate@example.test'").run();
      expect((await accept(fixture, accepted.token, target.toUpperCase())).status).toBe(201);
      for (const { invitation, token } of duplicates) {
        expect(db.prepare('SELECT used_at, revoked_at, version FROM invitations WHERE id = ?').get(invitation.id))
          .toMatchObject({ used_at: null, revoked_at: expect.any(Number), version: invitation.version + 1 });
        expect(db.prepare('SELECT state, envelope FROM mail_outbox WHERE subject_ref = ?').get(invitation.id))
          .toEqual({ state: 'cancelled', envelope: null });
        expect(errorCode(await accept(fixture, token, target))).toBe('invalid_invitation');
      }
      const active = result(await fixture.raw(invites, owner.headers), invitationPageSchema);
      expect(active.items.some(invitation => invitation.email === target)).toBe(false);
    } finally { db.close(); }
  });

  it('hides and cancels queued legacy invitations for already registered addresses', async () => {
    const owner = await fixture.session('admin');
    const now = Date.now();
    const invitation = await fixture.store.account({ action: 'createInvitation', actorId: fixture.memberIds.admin, token: browserSecret(),
      now, origin: fixture.controlOrigin, mailVersion: 18, role: { globalRole: 'Member', defaultRole: 'designer' },
      email: { display: 'legacy-occupied@example.test', key: 'legacy-occupied@example.test' } });
    if (!invitation) throw new Error('Could not seed legacy invitation.');
    const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'));
    try {
      db.prepare('UPDATE invitations SET bound_email_key = ? WHERE id = ?').run(admin.email.toLowerCase(), invitation.id);
      const active = result(await fixture.raw(invites, owner.headers), invitationPageSchema);
      expect(active.items.some(item => item.id === invitation.id)).toBe(false);
      expect(await fixture.store.account({ action: 'claimMail', now, transportVersion: 18 })).toBeNull();
      expect(db.prepare('SELECT state, envelope FROM mail_outbox WHERE subject_ref = ?').get(invitation.id))
        .toEqual({ state: 'cancelled', envelope: null });
    } finally { db.close(); }
  });
  it('creates and signs in one invited user even when two browsers submit together', async () => {
    const owner = await fixture.session('admin');
    const { invitation, link, token } = await issue(fixture, owner.headers, 'Саша@пример.рф');
    expect(link.origin).toBe(fixture.controlOrigin);
    expect(link.search).toBe('');
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    const [a, b] = await Promise.all([anonymous(fixture), anonymous(fixture)]);
    expect((await fixture.raw(link.pathname)).status).toBe(200);
    const inspect = await fixture.raw(invitePath + '/inspect', a, 'POST', { secret: token });
    expect(result(inspect, inviteDetailsSchema)).toMatchObject({ email: 'Саша@пример.рф', inviter: admin.name });
    const input = { secret: token, name: 'Саша Ёлкин', email: 'саша@xn--e1afmkfd.xn--p1ai', password: admin.password };
    const responses = await Promise.all([a, b].map(headers => fixture.raw(invitePath + '/accept', headers, 'POST', input)));
    expect(responses.map(response => response.status).sort()).toEqual([201, 400]);
    const created = responses.find(response => response.status === 201);
    if (!created) throw new Error('Missing successful acceptance.');
    expect(await fixture.success('design_list_projects', {}, sessionHeaders(fixture, created))).toEqual({ projects: [] });

    const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT token_digest, used_by, revoked_at FROM invitations WHERE id = ?').get(invitation.id))
        .toMatchObject({ token_digest: secretDigest(token), used_by: expect.any(String), revoked_at: null });
      expect(db.prepare("SELECT count(*) AS total FROM users WHERE email_key = ?").get(input.email)).toMatchObject({ total: 1 });
      expect(db.prepare("SELECT count(*) AS total FROM project_events WHERE entity_id = ? AND action = 'invitation_accepted'").get(invitation.id))
        .toMatchObject({ total: 1 });
    } finally { db.close(); }
  });

  it('keeps an address-bound link active after wrong input, then rejects revoked and expired links uniformly', async () => {
    const owner = await fixture.session('admin');
    const member = await fixture.session('client');
    const before = result(await fixture.raw(invites, owner.headers), invitationPageSchema).total;
    const { invitation, token } = await issue(fixture, owner.headers, 'target@example.test');
    expect(invitation.delivery).toBe('unavailable');
    expect((await fixture.raw(invites, member.headers)).status).toBe(403);
    expect(errorCode(await accept(fixture, token, 'wrong@example.test'))).toBe('invalid_invitation');
    const challenge = await anonymous(fixture);
    expect((await fixture.raw(invitePath + '/inspect', { ...challenge, Origin: 'https://other.example.test' }, 'POST', { secret: token })).status).toBe(403);
    expect((await fixture.raw(invitePath + '/inspect', challenge, 'POST', { secret: token })).status).toBe(200);
    expect(result(await fixture.raw(invites, owner.headers), invitationPageSchema).total).toBe(before + 1);
    const path = invites + '/' + invitation.id;
    expect((await fixture.raw(path, owner.headers, 'DELETE', {})).status).toBe(428);
    expect((await fixture.raw(path, { ...owner.headers, ...matchVersion(invitation.version) }, 'DELETE', {})).status).toBe(200);
    expect(result(await fixture.raw(invites, owner.headers), invitationPageSchema).total).toBe(before);
    expect(errorCode(await accept(fixture, token, 'target@example.test'))).toBe('invalid_invitation');

    const expired = browserSecret();
    await fixture.store.account({ action: 'createInvitation', actorId: fixture.memberIds.admin, token: expired,
      now: Date.now() - 8 * 24 * 60 * 60_000, origin: fixture.controlOrigin, mailVersion: null,
      role: { globalRole: 'Member', defaultRole: 'designer' }, email: null });
    expect(errorCode(await accept(fixture, expired, 'expired@example.test'))).toBe('invalid_invitation');
    expect(result(await fixture.raw(invites, owner.headers), invitationPageSchema).total).toBe(before);
  });

  it('rotates a lost link and allows free email input only for the current link', async () => {
    const owner = await fixture.session('admin');
    const { invitation, token } = await issue(fixture, owner.headers, null);
    expect(invitation.delivery).toBe('link');
    const rotation = await fixture.raw(`${invites}/${invitation.id}/rotate`, { ...owner.headers, ...matchVersion(invitation.version) }, 'POST', {});
    expect(rotation.status).toBe(200);
    const replacement = result(rotation, invitationIssuedSchema);
    expect(replacement.invitation.linkVersion).toBe(invitation.linkVersion + 1);
    const updated = new URL(replacement.url).hash.slice(1);
    expect(updated).not.toBe(token);
    expect(errorCode(await accept(fixture, token, 'link-only@example.test'))).toBe('invalid_invitation');
    const conflict = await accept(fixture, updated, admin.email);
    expect(conflict.status).toBe(409);
    expect(errorCode(conflict)).toBe('email_conflict');
    expect((await accept(fixture, updated, 'link-only@example.test')).status).toBe(201);
  });
});

it('retries a failed mail with the same active fragment and Message-ID', async () => {
  const mail = externalMailFixture(message => message.attempt === 1 ? 'failed' : 'sent');
  const standalone = await externalEditorFixture({ mailSender: mail.sender });
  try {
    const owner = await standalone.session('admin');
    const email = 'retry@example.test';
    const { invitation, url, token } = await issue(standalone, owner.headers, email);
    expect(invitation.delivery).toBe('queued');
    const list = async () => result(await standalone.raw(invites, owner.headers), invitationPageSchema).items[0];
    await vi.waitFor(async () => expect((await list())?.delivery).toBe('failed'), { timeout: 4000 });
    const first = mail.received('invitation', email);
    expect(first).toMatchObject({ content: url, attempt: 1 });
    const db = new DatabaseSync(path.join(standalone.stateDir, 'design.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT envelope FROM mail_outbox WHERE subject_ref = ?').get(invitation.id)).toMatchObject({ envelope: null });
    } finally { db.close(); }
    const retry = invites + '/' + invitation.id + '/retry';
    const headers = { ...owner.headers, ...matchVersion(invitation.version) };
    expect((await standalone.raw(retry, headers, 'POST', { secret: browserSecret() })).status).toBe(409);
    expect((await standalone.raw(retry, headers, 'POST', { secret: token })).status).toBe(200);
    await vi.waitFor(async () => expect((await list())?.delivery).toBe('sent'), { timeout: 4000 });
    expect(mail.received('invitation', email)).toMatchObject({ messageKey: first?.messageKey, content: url, attempt: 2 });
    expect((await accept(standalone, token, email)).status).toBe(201);
  } finally { await standalone.close(); }
});

it('resends a delivered link without a browser token and fences concurrent or in-flight attempts', async () => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn<MailSender['send']>().mockImplementation(async (_message, _signal, checkClaim) => {
    if (send.mock.calls.length > 1) await held;
    return await checkClaim() ? 'sent' : 'failed';
  });
  const standalone = await externalEditorFixture({ mailSender: { transportVersion: 1, send } });
  try {
    const owner = await standalone.session('admin');
    const email = 'resend-delivered@example.test';
    const { invitation, url, token } = await issue(standalone, owner.headers, email);
    async function listed() {
      const page = result(await standalone.raw(invites, owner.headers), invitationPageSchema);
      return page.items.find(item => item.id === invitation.id);
    }
    await vi.waitFor(async () => expect((await listed())?.delivery).toBe('sent'));
    const retry = (version: number) => standalone.raw(invites + '/' + invitation.id + '/retry',
      { ...owner.headers, ...matchVersion(version) }, 'POST', {});
    const attempts = await Promise.all([retry(invitation.version), retry(invitation.version)]);
    expect(attempts.map(response => response.status).sort()).toEqual([200, 409]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(await listed()).toMatchObject({ version: invitation.version + 1, linkVersion: invitation.linkVersion });
    expect((await retry(invitation.version + 1)).status).toBe(409);
    const first = send.mock.calls[0]?.[0];
    const second = send.mock.calls[1]?.[0];
    expect(first).toMatchObject({ content: url, attempt: 1 });
    expect(second).toMatchObject({ content: url, attempt: 1 });
    expect(second?.messageKey).not.toBe(first?.messageKey);
    expect((await accept(standalone, token, email)).status).toBe(201);
    const checkClaim = send.mock.calls[1]?.[2];
    expect(await checkClaim?.()).toBe(false);
    release();
    const db = new DatabaseSync(path.join(standalone.stateDir, 'design.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT state, envelope, resend_envelope FROM mail_outbox WHERE subject_ref = ? ORDER BY rowid').all(invitation.id))
        .toEqual([{ state: 'sent', envelope: null, resend_envelope: null }, { state: 'cancelled', envelope: null, resend_envelope: null }]);
    } finally { db.close(); }
  } finally { release(); await standalone.close(); }
});

it('requires explicit rotation for a legacy sent invitation without its original link', async () => {
  const mail = externalMailFixture();
  const standalone = await externalEditorFixture({ mailSender: mail.sender });
  try {
    const owner = await standalone.session('admin');
    const email = 'legacy-sent@example.test';
    const { invitation, token } = await issue(standalone, owner.headers, email);
    const list = async () => result(await standalone.raw(invites, owner.headers), invitationPageSchema).items[0];
    await vi.waitFor(async () => expect((await list())?.delivery).toBe('sent'), { timeout: 4000 });
    const db = new DatabaseSync(path.join(standalone.stateDir, 'design.sqlite'));
    try { db.prepare('UPDATE mail_outbox SET resend_envelope = NULL WHERE subject_ref = ?').run(invitation.id); }
    finally { db.close(); }
    const route = invites + '/' + invitation.id;
    const headers = { ...owner.headers, ...matchVersion(invitation.version) };
    expect(errorCode(await standalone.raw(route + '/retry', headers, 'POST', {}))).toBe('invitation_rotation_required_conflict');
    expect(await list()).toMatchObject({ version: invitation.version, delivery: 'sent' });
    const inspect = async () => standalone.raw(invitePath + '/inspect', await anonymous(standalone), 'POST', { secret: token });
    expect((await inspect()).status).toBe(200);
    expect((await standalone.raw(route + '/rotate', headers, 'POST', { mailRequired: true })).status).toBe(200);
    expect(errorCode(await inspect())).toBe('invalid_invitation');
  } finally { await standalone.close(); }
});
