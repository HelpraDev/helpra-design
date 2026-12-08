import { execFile } from 'node:child_process';
import { readFile, mkdtemp, rm, stat, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializeExternalAdmin } from '../../src/service/external/bootstrap.js';
import { browserSecret } from '../../src/service/external/csrf.js';
import { openExternalStore, type ExternalStore } from '../../src/service/external/store.js';
import { gitOrigins, gitTokens, alternateToken } from '../fixtures/external-git-provider.js';
import { cli, writeAdminFixture } from '../fixtures/external-network.js';

let directory: string;
let stateDir: string;
let filename: string;
let keyFile: string;
let store: ExternalStore;

const exec = promisify(execFile);
const open = () => openExternalStore({ mode: 'external', stateDir });
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-secrets-'));
  stateDir = path.join(directory, 'state');
  filename = path.join(stateDir, 'design.sqlite');
  keyFile = path.join(stateDir, 'account-master.key');
  store = await open();
});

afterEach(async () => {
  await store?.close();
  await rm(directory, { recursive: true, force: true });
});

async function save(label: string, secret: string = gitTokens.github) {
  const result = await store.integration({ action: 'saveGitProfile', now: Date.now(),
    profile: { label, secret, provider: 'github', baseOrigin: gitOrigins.github, account: 'mock-owner', tokenPermission: null } });
  if (result.state !== 'saved') throw new Error('Failed to create test profile.');
  return result.profile;
}

it('keeps one private master key, independent nonces and authenticated versions outside public DTOs and SQLite', async () => {
  const first = await save('First');
  const second = await save('Second');
  expect(first).toMatchObject({ hasSecret: true, verification: 'verified' });
  expect(JSON.stringify([first, second])).not.toContain(gitTokens.github);
  const update = await store.integration({ action: 'saveGitProfile', id: first.id, expectedVersion: first.version, now: Date.now(),
    profile: { label: first.label, secret: alternateToken, provider: 'github', baseOrigin: gitOrigins.github,
      account: 'mock-owner', tokenPermission: null } });
  expect(update.state).toBe('saved');
  const rawKey = await readFile(keyFile, 'utf8');
  if (process.platform !== 'win32') expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, length(nonce) AS nonceSize, hex(nonce) AS nonce, length(auth_tag) AS tagSize FROM secret_values').all();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.nonce)).size).toBe(2);
    expect(rows.every(row => row.nonceSize === 12 && row.tagSize === 16)).toBe(true);
    for (const file of [filename, filename + '-wal']) {
      const data = await readFile(file);
      for (const value of [gitTokens.github, alternateToken, rawKey]) expect(data.includes(value)).toBe(false);
      expect(data.includes(Buffer.from(rawKey, 'base64url'))).toBe(false);
    }
  } finally { db.close(); }
  await store.close();
  store = await open();
  expect(await store.integration({ action: 'gitCredential', id: first.id, version: first.version + 1 })).toBe(alternateToken);
});

it('fails explicitly for a modified AEAD version or tag, and does not mint a replacement for a missing key', async () => {
  const profile = await save('Existing');
  const credential = () => store.integration({ action: 'gitCredential', id: profile.id, version: profile.version });
  await store.close();
  const db = new DatabaseSync(filename);
  try {
    db.prepare('UPDATE secret_values SET version = version + 1 WHERE id = ?').run(profile.id);
    store = await open();
    await expect(credential()).rejects.toMatchObject({ code: 'external_secret_invalid' });
    await store.close();
    db.prepare('UPDATE secret_values SET version = version - 1, auth_tag = zeroblob(16) WHERE id = ?').run(profile.id);
  } finally { db.close(); }
  store = await open();
  await expect(credential()).rejects.toMatchObject({ code: 'external_secret_invalid' });
  await store.close();
  await rename(keyFile, keyFile + '.fixture-saved');
  store = await open();
  await expect(credential()).rejects.toMatchObject({ code: 'external_account_key_unavailable' });
  await expect(stat(keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('refuses to regenerate a missing key when only a sent invitation has encrypted data', async () => {
  await initializeExternalAdmin(store, { required: true, adminFile: await writeAdminFixture(directory), signal: new AbortController().signal });
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const actorId = db.prepare("SELECT id FROM users WHERE global_role = 'Admin'").get()?.id;
    if (typeof actorId !== 'string') throw new Error('Missing fixture account.');
    const now = Date.now();
    const origin = 'https://design.example.test';
    const email = 'retained-only@example.test';
    const invite = await store.account({ action: 'createInvitation', actorId, now, token: browserSecret(), mailVersion: 1, origin,
      email: { key: email, display: email }, role: { globalRole: 'Member', defaultRole: 'developer' } });
    const message = await store.account({ action: 'claimMail', transportVersion: 1, now });
    if (!invite || !message) throw new Error('Missing fixture invitation.');
    await store.account({ action: 'finishMail', id: message.id, attempt: message.attempt, now, result: 'sent' });
    expect(db.prepare('SELECT envelope, resend_envelope FROM mail_outbox').all()).toEqual([
      { envelope: null, resend_envelope: expect.any(String) },
    ]);
    await store.close();
    await rename(keyFile, keyFile + '.fixture-saved');
    store = await open();
    const retry = { action: 'retryInvitation' as const, id: invite.id, version: invite.version, actorId, origin, now, mailVersion: 1 };
    await expect(store.account(retry)).rejects.toMatchObject({ code: 'external_account_key_unavailable' });
    await expect(stat(keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { db.close(); }
});

it('resumes key rotation after restart and rewraps Git, pending mail and previously sent invitation links', async () => {
  const profile = await save('Rotate me');
  await initializeExternalAdmin(store, { required: true, adminFile: await writeAdminFixture(directory), signal: new AbortController().signal });
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const id = db.prepare("SELECT id FROM users WHERE global_role = 'Admin'").get()?.id;
    if (typeof id !== 'string') throw new Error('Missing fixture account');
    const token = browserSecret();
    const now = Date.now();
    const invite = await store.account({ action: 'createInvitation', actorId: id, now, token, mailVersion: 1,
      origin: 'https://design.example.test', email: { key: 'mail@example.test', display: 'mail@example.test' },
      role: { globalRole: 'Member', defaultRole: 'developer' } });
    const delivered = await store.account({ action: 'claimMail', transportVersion: 1, now });
    if (!invite || !delivered) throw new Error('Missing fixture invitation.');
    await store.account({ action: 'finishMail', id: delivered.id, attempt: delivered.attempt, now, result: 'sent' });
    const challenge = await store.account({ action: 'startEmailChange', userId: id, epoch: 1, version: 1,
      email: { key: 'changed@example.test', display: 'changed@example.test' }, now, transportVersion: 1 });
    if (typeof challenge !== 'object') throw new Error('Missing email change challenge.');
    const initial = db.prepare('SELECT kid FROM secret_values WHERE id = ?').get(profile.id)?.kid;
    expect(await store.integration({ action: 'rotateKey' })).toBe('pending');
    const saved = await readFile(keyFile, 'utf8');
    expect(saved).toContain('"rotating":true');
    expect(db.prepare('SELECT kid FROM secret_values WHERE id = ?').get(profile.id)?.kid).toBe(initial);
    await store.close();

    store = await open();
    expect(await store.integration({ action: 'gitCredential', id: profile.id, version: profile.version })).toBe(gitTokens.github);
    await store.close();
    const { stdout, stderr } = await exec(process.execPath, [cli, 'admin', 'rotate-key', '--state-dir', stateDir]);
    expect(stdout).toContain('"event":"external_key_rotated"');
    expect(stdout + stderr).not.toContain(gitTokens.github);
    expect(stdout + stderr).not.toContain(token);

    store = await open();
    expect(await readFile(keyFile, 'utf8')).toContain('"rotating":false');
    expect(db.prepare('SELECT kid, version FROM secret_values WHERE id = ?').get(profile.id)).not.toMatchObject({ kid: initial });
    const retained = db.prepare('SELECT resend_envelope FROM mail_outbox WHERE id = ?').get(delivered.id)?.resend_envelope;
    expect(retained).toEqual(expect.any(String));
    expect(retained).not.toContain(String(initial));
    expect(await store.account({ action: 'retryInvitation', id: invite.id, version: invite.version, actorId: id,
      origin: 'https://design.example.test', now, mailVersion: 1 })).toBe('queued');
    const messages = [
      await store.account({ action: 'claimMail', transportVersion: 1, now }),
      await store.account({ action: 'claimMail', transportVersion: 1, now }),
    ];
    expect(messages.find(mail => mail?.purpose === 'invitation')?.content).toBe('https://design.example.test/invite#' + token);
    const code = messages.find(mail => mail?.purpose === 'email_code')?.content;
    expect(code).toMatch(/^\d{6}$/u);
    expect(await store.account({ action: 'verifyOldCode', userId: id, epoch: 1, now, id: challenge.challengeId, version: challenge.version,
      code: code ?? '', origin: 'https://design.example.test', transportVersion: 1 })).toEqual({ status: 'verified' });
    const envelope = db.prepare("SELECT envelope FROM mail_outbox WHERE subject_ref = ? ORDER BY rowid DESC LIMIT 1").get(invite.id)?.envelope;
    expect(envelope).not.toContain(String(initial));
    expect(await store.integration({ action: 'gitCredential', id: profile.id, version: profile.version })).toBe(gitTokens.github);
  } finally { db.close(); }
});
