import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { challengeSchema, invitationPageSchema, oldCodeResultSchema, profileSchema } from '../../src/contracts/external-account.js';
import { externalIntegrationApi, smtpViewSchema } from '../../src/contracts/external-integrations.js';
import type { MailDelivery } from '../../src/service/external/account-protocol.js';
import { deliverSmtp, smtpIdentity } from '../../src/service/external/integrations/smtp.js';
import { accept, adminPath, anonymous, errorCode, issue, matchVersion, profilePath, result, verifyPath } from '../fixtures/external-account.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { smtpAlternatives, smtpPassword, smtpServerFixture } from '../fixtures/external-smtp-server.js';

const route = externalIntegrationApi.smtp;
const nullResult = z.null();
const readDelivery = adminPath + '/invitations';
let fixture: ExternalEditorFixture;
let smtp: Awaited<ReturnType<typeof smtpServerFixture>>;

beforeAll(async () => {
  smtp = await smtpServerFixture();
  fixture = await externalEditorFixture({ integrationNetwork: smtp.network });
});

afterAll(async () => { await fixture?.close(); await smtp?.close(); });
afterEach(() => vi.restoreAllMocks());

it.each([
  ['Helpra Design <design@HELPRA.APP>', 'https://studio.helpra.app', 'helpra.app'],
  ['Helpra Design <  design@HELPRA.APP  >', 'https://studio.helpra.app', 'helpra.app'],
  ['design@ПРИМЕР.РФ', 'https://studio.helpra.app', 'xn--e1afmkfd.xn--p1ai'],
  ['design@127.0.0.1', 'https://STUDIO.HELPRA.APP:4310', 'studio.helpra.app'],
  ['design@bad-.app', 'https://пример.рф', 'xn--e1afmkfd.xn--p1ai'],
  ['design@bad.app\r\n', 'https://studio.helpra.app', 'studio.helpra.app'],
  ['design@bad.app/path', 'https://studio.helpra.app', 'studio.helpra.app'],
  [`design@${'a'.repeat(64)}.app`, 'https://studio.helpra.app', 'studio.helpra.app'],
  ['design@bad domain.app', 'https://127.0.0.1', 'helpra-design.local'],
  ['design@bad_domain.app', 'https://[::1]', 'helpra-design.local'],
  ['design@localhost', 'https://studio.\nhelpra.app', 'helpra-design.local'],
])('resolves a safe SMTP identity for %s', (sender, origin, expected) => {
  expect(smtpIdentity(sender, origin)).toBe(expected);
});

function expectBilingualHeading({ text, html }: ReturnType<typeof smtpAlternatives>, ru: string, en: string): void {
  expect(text.split('\n').slice(0, 2)).toEqual([ru, en]);
  const heading = /<h1\b[^>]*>([\s\S]*?)<\/h1>/u.exec(html)?.[1] ?? '';
  expect(heading).toContain(ru);
  expect(/<span lang="en"[^>]*>([^<]+)<\/span>/u.exec(heading)?.[1]).toBe(en);
}

it('configures STARTTLS, authenticates after TLS, sends a test and delivers a single-use invitation after a temporary refusal', async () => {
  const owner = await fixture.session('admin');
  const initial = result(await fixture.raw(route, owner.headers), smtpViewSchema);
  expect(initial).toEqual({ enabled: false, hasSecret: false, settings: null, verification: 'unverified', version: 1 });
  const signed = (version: number) => ({ ...owner.headers, ...matchVersion(version) });
  expect((await fixture.raw(route, (await fixture.session('designer')).headers)).status).toBe(403);
  const tested = await fixture.raw(route + '/test', signed(initial.version), 'POST', { settings: smtp.config, recipient: 'test@example.test' });
  expect(tested.status).toBe(200);
  expect(result(tested, nullResult)).toBeNull();
  const testMail = smtp.messages.find(message => message.recipient === 'test@example.test');
  expect(testMail).toMatchObject({ secure: true, from: 'design@example.test', ehlo: 'example.test',
    messageId: expect.stringMatching(/@example\.test>$/u) });
  expectBilingualHeading(smtpAlternatives(testMail?.raw ?? ''), 'SMTP подключён', 'SMTP connected');
  expect(result(await fixture.raw(route, owner.headers), smtpViewSchema)).toEqual(initial);
  const saved = await fixture.raw(route, signed(initial.version), 'PUT', { enabled: true, settings: smtp.config });
  expect(saved.status).toBe(200);
  expect(saved.body).not.toContain(smtpPassword);
  const view = result(saved, smtpViewSchema);
  expect(view).toMatchObject({ enabled: true, hasSecret: true, settings: { tlsPolicy: 'starttls' }, verification: 'verified', version: 2 });
  expect((await fixture.raw(route, signed(initial.version), 'PUT', { enabled: false })).status).toBe(409);
  expect(errorCode(await fixture.raw(route, signed(view.version), 'PUT', {
    enabled: true, settings: { ...smtp.config, secret: undefined, login: 'new-identity' },
  }))).toBe('smtp_password_required');

  const recipient = 'retry-after-450@example.test';
  const logger = vi.spyOn(console, 'info').mockImplementation(() => {});
  smtp.refuse(recipient, 450);
  const { url, token, invitation } = await issue(fixture, owner.headers, recipient);
  expect(invitation.delivery).toBe('queued');
  const status = async () => result(await fixture.raw(readDelivery, owner.headers), invitationPageSchema).items
    .find(item => item.id === invitation.id);
  await vi.waitFor(async () => expect(await status()).toMatchObject({
    delivery: 'retrying', deliveryError: 'smtp_temporary_unavailable',
  }), { timeout: 3000 });
  await vi.waitFor(async () => expect((await status())?.delivery).toBe('sent'), { timeout: 6000 });
  const attempts = smtp.attempts.filter(message => message.recipient === recipient);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toMatchObject({ secure: true, ehlo: 'example.test', messageId: expect.stringMatching(/^<[^>]+@example\.test>$/u) });
  expect(attempts[1]?.messageId).toBe(attempts[0]?.messageId);
  const invitationMail = smtpAlternatives(attempts[0]?.raw ?? '');
  expectBilingualHeading(invitationMail, 'Приглашение в Helpra Design', 'Invitation to Helpra Design');
  expect(smtpAlternatives(attempts[1]?.raw ?? '')).toEqual(invitationMail);
  expect(invitationMail.text.split('\n')).toContain(url);
  expect(invitationMail.text).toContain(invitation.expiresAt.slice(0, 19).replace('T', ' ') + ' UTC');
  expect(invitationMail.html).toContain(`href="${url}"`);
  const logs = logger.mock.calls.flat().map(value => String(value));
  expect(logs).toContainEqual(expect.stringContaining('"errorCode":"smtp_temporary_unavailable"'));
  expect(logs).toContainEqual(expect.stringContaining('"status":"sent","responseCode":250'));
  expect(logs).toContainEqual(expect.stringContaining(JSON.stringify(attempts[0]?.messageId)));
  for (const sensitive of [url, token, smtpPassword, recipient, 'Queued in local fixture', 'Synthetic delivery refusal']) {
    expect(logs.join('\n')).not.toContain(sensitive);
  }
  expect((await accept(fixture, token, recipient)).status).toBe(201);
  expect(errorCode(await accept(fixture, token, recipient))).toBe('invalid_invitation');
  const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'), { readOnly: true });
  try {
    expect(db.prepare('SELECT envelope, state, message_id FROM mail_outbox WHERE subject_ref = ?').get(invitation.id))
      .toEqual({ envelope: null, state: 'sent', message_id: attempts[0]?.messageId });
  } finally { db.close(); }
  for (const extension of ['', '-wal']) {
    const bytes = await readFile(path.join(fixture.stateDir, 'design.sqlite' + extension));
    expect(bytes.includes(smtpPassword)).toBe(false);
    expect(bytes.includes(token)).toBe(false);
  }
  const exported = await fixture.success('design_export', { workingCopyId: fixture.a.workingCopyId, scope: { kind: 'project' }, format: 'source' }, owner.headers);
  const archive = exported.files[0];
  if (!archive) throw new Error('Missing source archive');
  const files = unzipSync((await fixture.raw(archive.resource.url, owner.headers)).bytes);
  expect(Object.keys(files).some(name => /account-master\.key|design\.sqlite/u.test(name))).toBe(false);
  expect(Object.values(files).some(content => Buffer.from(content).includes(smtpPassword))).toBe(false);
});

it('delivers both steps of an email change and falls back to manual links when SMTP is disabled', async () => {
  const owner = await fixture.session('admin');
  const started = result(await fixture.raw(route, owner.headers), smtpViewSchema);
  if (!started.enabled) {
    result(await fixture.raw(route, { ...owner.headers, ...matchVersion(started.version) }, 'PUT', {
      enabled: true, settings: smtp.config,
    }), smtpViewSchema);
  }
  const oldEmail = fixtureEmail('client');
  const newEmail = 'verified-new-address@example.test';
  const client = await fixture.session('client');
  const before = result(await fixture.raw(profilePath, client.headers), profileSchema);
  expect(before.mailEnabled).toBe(true);
  const challenge = result(await fixture.raw(verifyPath, { ...client.headers, ...matchVersion(before.version) }, 'POST', {
    email: newEmail, currentPassword: admin.password,
  }), challengeSchema);
  const mail = (recipient: string) => smtp.messages.find(message => message.recipient === recipient);
  await vi.waitFor(() => expect(mail(oldEmail)).toBeDefined(), { timeout: 4000 });
  const codeMail = smtpAlternatives(mail(oldEmail)?.raw ?? '');
  expectBilingualHeading(codeMail, 'Код подтверждения', 'Verification code');
  const code = /^Код \/ Code: (\d{6})$/mu.exec(codeMail.text)?.[1];
  expect(code).toBeDefined();
  expect(codeMail.html).toContain(`>${code}</td>`);
  const verified = result(await fixture.raw(verifyPath + '/verify-old', { ...client.headers, ...matchVersion(challenge.version) },
    'POST', { challengeId: challenge.challengeId, code }), oldCodeResultSchema);
  expect(verified.status).toBe('verified');
  await vi.waitFor(() => expect(mail(newEmail)).toBeDefined(), { timeout: 4000 });
  const confirmationMail = smtpAlternatives(mail(newEmail)?.raw ?? '');
  expectBilingualHeading(confirmationMail, 'Подтвердите новый адрес', 'Confirm your new email');
  const link = new URL(confirmationMail.text.split('\n').find(line => line.includes('/verify-email#')) ?? '');
  expect(confirmationMail.html).toContain(`href="${link.href}"`);
  const body = { secret: link.hash.slice(1) };
  expect((await fixture.raw(verifyPath + '/confirm-new', await anonymous(fixture), 'POST', body)).status).toBe(200);
  expect(errorCode(await fixture.raw(verifyPath + '/confirm-new', await anonymous(fixture), 'POST', body))).toBe('invalid_email_link');
  await vi.waitFor(() => expect(smtp.messages.filter(message => message.recipient === oldEmail)).toHaveLength(2), { timeout: 4000 });
  const notice = smtpAlternatives(smtp.messages.findLast(message => message.recipient === oldEmail)?.raw ?? '');
  expectBilingualHeading(notice, 'Адрес аккаунта изменён', 'Account email changed');
  expect(notice.html).not.toContain('href=');

  const active = result(await fixture.raw(route, owner.headers), smtpViewSchema);
  const disabled = result(await fixture.raw(route, { ...owner.headers, ...matchVersion(active.version) }, 'PUT', { enabled: false }), smtpViewSchema);
  expect(disabled).toMatchObject({ enabled: false, hasSecret: true, version: active.version + 1 });
  const manualRecipient = 'manual-smtp-off@example.test';
  const invite = await issue(fixture, owner.headers, manualRecipient);
  expect(invite.invitation.delivery).toBe('unavailable');
  expect(smtp.attempts.some(message => message.recipient === manualRecipient)).toBe(false);
  expect((await accept(fixture, invite.token, manualRecipient)).status).toBe(201);
  const developer = await fixture.session('developer');
  const profile = result(await fixture.raw(profilePath, developer.headers), profileSchema);
  expect(profile.mailEnabled).toBe(false);
  expect(errorCode(await fixture.raw(verifyPath, { ...developer.headers, ...matchVersion(profile.version) }, 'POST',
    { email: 'off@example.test', currentPassword: admin.password }))).toBe('mail_disabled');
});

it('rejects injected sender, recipient and Message-ID values before opening an SMTP connection', async () => {
  const open = vi.fn(smtp.network.open);
  const network = { ...smtp.network, open };
  const message: MailDelivery = {
    purpose: 'email_changed', id: '506575ec-f999-4f5d-bb4c-fe219bbc8b59',
    messageKey: '<506575ec-f999-4f5d-bb4c-fe219bbc8b59@helpra-design.local>',
    recipient: 'recipient@example.test', content: 'email_changed', attempt: 1, expiresAt: Date.now() + 60_000,
  };
  const extraHeader = '\r\nX-Probe: inert';
  const signal = AbortSignal.timeout(1000);
  for (const [settings, mail] of [
    [{ ...smtp.config, from: smtp.config.from + extraHeader }, message],
    [smtp.config, { ...message, recipient: message.recipient + extraHeader }],
    [smtp.config, { ...message, messageKey: message.messageKey + extraHeader }],
  ] as const) {
    expect(await deliverSmtp(network, settings, mail, signal, fixture.controlOrigin)).toEqual({ result: 'failed', failure: 'invalid_payload' });
  }
  expect(open).not.toHaveBeenCalled();
});

it('uses the control hostname for EHLO and a legacy queued Message-ID when the sender domain is an IP', async () => {
  const id = '88b871d3-21ee-41c2-af08-2f0a18095f7e';
  const recipient = 'fallback-identity@example.test';
  const message: MailDelivery = {
    purpose: 'email_changed', id, messageKey: `<${id}@helpra-design.local>`, recipient,
    content: 'email_changed', attempt: 1, expiresAt: Date.now() + 60_000,
  };
  const signal = AbortSignal.timeout(5000);
  const settings = { ...smtp.config, from: 'design@127.0.0.1' };
  expect(await deliverSmtp(smtp.network, settings, message, signal, 'https://studio.example.test:443')).toBe('sent');
  expect(smtp.messages.find(mail => mail.recipient === recipient))
    .toMatchObject({ ehlo: 'studio.example.test', messageId: `<${id}@studio.example.test>` });
  const legacyMessageId = message.messageKey;
  expect(await deliverSmtp(smtp.network, { ...smtp.config, from: 'Helpra <  design@example.test  >' }, {
    ...message, attempt: 2, messageId: legacyMessageId,
  }, AbortSignal.timeout(5000), 'https://studio.other.test')).toBe('sent');
  expect(smtp.messages.findLast(mail => mail.recipient === recipient))
    .toMatchObject({ from: 'design@example.test', ehlo: 'example.test', messageId: legacyMessageId });
});

it('closes an authenticated SMTP session before MAIL FROM when an invitation is revoked during AUTH', async () => {
  let observed: (id: string) => void = () => {};
  const started = new Promise<string>(resolve => { observed = resolve; });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let holdAuth = false;
  const relay = await smtpServerFixture({ async beforeAuth(id) {
    if (holdAuth) { observed(id); await held; }
  } });
  const setup = await externalEditorFixture({ integrationNetwork: relay.network });
  try {
    const owner = await setup.session('admin');
    const initial = result(await setup.raw(route, owner.headers), smtpViewSchema);
    expect((await setup.raw(route, { ...owner.headers, ...matchVersion(initial.version) }, 'PUT',
      { enabled: true, settings: relay.config })).status).toBe(200);
    holdAuth = true;
    const { invitation } = await issue(setup, owner.headers, 'cancel-in-handshake@example.test');
    const connection = await started;
    expect((await setup.raw(`${adminPath}/invitations/${invitation.id}`,
      { ...owner.headers, ...matchVersion(invitation.version) }, 'DELETE', {})).status).toBe(200);
    release();
    await vi.waitFor(() => expect(relay.closed(connection)).toBe(true));
    expect(relay.mailFromCount()).toBe(0);
    expect(relay.attempts).toHaveLength(0);
    const db = new DatabaseSync(path.join(setup.stateDir, 'design.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT state, envelope, message_id FROM mail_outbox WHERE subject_ref = ?').get(invitation.id))
        .toEqual({ state: 'cancelled', envelope: null, message_id: null });
    } finally { db.close(); }
  } finally {
    release();
    await setup.close();
    await relay.close();
  }
});

it('supports implicit TLS and requires STARTTLS before disclosing an SMTP credential', async () => {
  const implicit = await smtpServerFixture({ implicit: true });
  const noTls = await smtpServerFixture({ refuseTls: true });
  const setup = await externalEditorFixture({ integrationNetwork: {
    async open(target, signal) {
      return (target.port === implicit.config.port ? implicit.network : noTls.network).open(target, signal);
    },
    tls: implicit.network.tls,
  } });
  try {
    const owner = await setup.session('admin');
    const send = (settings: typeof implicit.config) => setup.raw(route + '/test', { ...owner.headers, ...matchVersion(1) },
      'POST', { settings, recipient: 'tls@example.test' });
    expect((await send(implicit.config)).status).toBe(200);
    expect(implicit.messages[0]).toMatchObject({ recipient: 'tls@example.test', secure: true });
    expect((await send(noTls.config)).status).toBeGreaterThanOrEqual(400);
    expect(noTls.authCount()).toBe(0);
    expect(noTls.attempts).toHaveLength(0);
  } finally { await setup.close(); await implicit.close(); await noTls.close(); }
});
