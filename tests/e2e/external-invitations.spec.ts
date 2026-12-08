import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { z } from 'zod';
import { invitationIssuedSchema } from '../../src/contracts/external-account.js';
import { externalAuthStateSchema } from '../../src/contracts/external-auth.js';
import { accept, adminPath, issue, matchVersion, result, sessionPath, verifyPath } from '../fixtures/external-account.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMailFixture } from '../fixtures/external-mail.js';
import { admin } from '../fixtures/external-network.js';

const storageKey = 'helpra-design:public-link:/invite';
const adminInvitations = adminPath + '/invitations';
const mail = externalMailFixture();
let fixture: ExternalEditorFixture;
let browser: Browser;

test.beforeAll(async () => {
  fixture = await externalEditorFixture({ tls: true, mailSender: mail.sender });
  browser = await fixture.launchBrowser();
});
test.afterAll(async () => { try { await browser?.close(); } finally { await fixture?.close(); } });

async function storedToken(page: Page, key = storageKey) {
  return page.evaluate(key => {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    return saved && typeof saved === 'object' && 'secret' in saved ? saved.secret : null;
  }, key);
}

async function holdPublicLinkResponse(page: Page, endpoint: string, secret: string, data: unknown) {
  await page.addInitScript(({ endpoint, secret, data }) => {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const matches = typeof input === 'string' && input.endsWith(endpoint) &&
        typeof init?.body === 'string' && init.body.includes(secret);
      if (!matches) return nativeFetch(input, init);
      // Fulfil even after AbortSignal aborts to exercise the application guard.
      document.documentElement.dataset.heldPublicLink = 'true';
      await new Promise<void>(resolve => window.addEventListener('test-release-link', () => resolve(), { once: true }));
      document.documentElement.dataset.releasedPublicLink = init.signal?.aborted ? 'aborted' : 'active';
      return Response.json({ ok: true, data });
    };
  }, { endpoint, secret, data });
}

async function acceptFromForm(page: Page) {
  await page.getByLabel('Your name').fill('Invited Person');
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByLabel('Repeat password').fill(admin.password);
  await page.getByRole('button', { name: 'Create account and sign in' }).click();
}

async function openPeople(page: Page) {
  await signIn(page, fixture.controlOrigin, admin.email, admin.password);
  await page.goto(fixture.controlOrigin + '/settings/people');
  await expect(page.getByRole('heading', { name: 'People and invitations' })).toBeVisible();
}

test('resumes an invitation when the fragment is gone and clears it after accepting', async () => {
  const owner = await fixture.session('admin');
  const email = 'reload-invite@example.test';
  const { url, token } = await issue(fixture, owner.headers, email);
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await expect(page.locator('input[name=email]')).toHaveValue(email);
    await expect(page).toHaveURL(fixture.controlOrigin + '/invite');
    expect(await storedToken(page)).toBe(token);
    expect(await page.evaluate(secret => Object.values(localStorage).some(value => value.includes(secret)), token)).toBe(false);
    await page.reload();
    await expect(page.locator('input[name=email]')).toHaveValue(email);
    await page.route('**/api/external/invitations/accept', route => route.fulfill({
      status: 503, json: { ok: false, error: { code: 'service_unavailable' } },
    }), { times: 1 });
    await acceptFromForm(page);
    await expect(page.getByRole('alert')).toBeVisible();
    expect(await storedToken(page)).toBe(token);
    await page.reload();
    await expect(page.locator('input[name=email]')).toHaveValue(email);
    await acceptFromForm(page);
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    expect(await storedToken(page)).toBeNull();
  } finally { await context.close(); }
});

test('accepts an invitation and opens the workspace even if the browser denies replaceState', async () => {
  const owner = await fixture.session('admin');
  const email = 'history-api-denied@example.test';
  const { url } = await issue(fixture, owner.headers, email);
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      history.replaceState = () => { throw new DOMException('History rewrite denied', 'SecurityError'); };
    });
    await page.goto(url);
    await expect(page.locator('input[name=email]')).toHaveValue(email);
    await expect(page).toHaveURL(url);
    expect(await storedToken(page)).toBeNull();
    await acceptFromForm(page);
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    await expect(page).toHaveURL(fixture.controlOrigin + '/');
  } finally { await context.close(); }
});

test('keeps the fragment secret on an inspect outage and clears it on terminal acceptance failure', async () => {
  const owner = await fixture.session('admin');
  const { invitation, url, token } = await issue(fixture, owner.headers, 'revoke-before-accept@example.test');
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await page.route('**/api/external/invitations/inspect', route => route.fulfill({
      status: 503, json: { ok: false, error: { code: 'invalid_invitation' } },
    }), { times: 1 });
    await page.goto(url);
    await expect(page.getByRole('alert')).toHaveText('The service is temporarily unavailable. Try again.');
    expect(await storedToken(page)).toBe(token);
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Join the team' })).toBeVisible();
    await expect(page.locator('input[name=name]')).toBeVisible();
    const revoked = await fixture.raw(adminInvitations + '/' + invitation.id,
      { ...owner.headers, ...matchVersion(invitation.version) }, 'DELETE', {});
    expect(revoked.status).toBe(200);
    await acceptFromForm(page);
    await expect(page.getByRole('alert')).toHaveText(/invitation is invalid/);
    expect(await storedToken(page)).toBeNull();
    await page.goto(url);
    await expect(page.getByRole('alert')).toHaveText(/invitation is invalid/);
    expect(await storedToken(page)).toBeNull();
  } finally { await context.close(); }
});

test('clears an unused invitation when leaving the link route', async () => {
  const owner = await fixture.session('admin');
  const { url, token } = await issue(fixture, owner.headers, null);
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await expect(page.getByRole('heading', { name: 'Join the team' })).toBeVisible();
    expect(await storedToken(page)).toBe(token);
    await page.goto(fixture.controlOrigin + '/login');
    await expect(page.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
    expect(await storedToken(page)).toBeNull();
  } finally { await context.close(); }
});

test('keeps a link-only invitation usable after submitting an occupied email', async () => {
  const owner = await fixture.session('admin');
  const { url, token } = await issue(fixture, owner.headers, null);
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('input[name=email]').fill(admin.email);
    await acceptFromForm(page);
    await expect(page.getByRole('alert')).toHaveText('This email address is unavailable.');
    expect(await storedToken(page)).toBe(token);
    await page.locator('input[name=email]').fill('corrected-invite@example.test');
    await acceptFromForm(page);
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    expect(await storedToken(page)).toBeNull();
  } finally { await context.close(); }
});

for (const operation of ['inspect', 'accept'] as const) {
  test(`discards a delayed ${operation} response after opening the next invitation`, async () => {
    const owner = await fixture.session('admin');
    const first = await issue(fixture, owner.headers, `stale-${operation}@example.test`);
    const nextEmail = `current-${operation}@example.test`;
    const next = await issue(fixture, owner.headers, nextEmail);
    const session = externalAuthStateSchema.parse(JSON.parse((await fixture.raw(sessionPath, owner.headers)).body));
    if (!session.user) throw new Error('Missing the fixture session.');
    const context = await browser.newContext({ locale: 'en-US' });
    try {
      const page = await context.newPage();
      await holdPublicLinkResponse(page, '/api/external/invitations/' + operation, first.token,
        operation === 'inspect' ? { email: first.invitation.email, inviter: admin.name } : session);
      await page.goto(first.url);
      if (operation === 'accept') await acceptFromForm(page);
      await expect(page.locator('html')).toHaveAttribute('data-held-public-link', 'true');
      await page.goto(next.url, { waitUntil: 'commit' });
      await expect(page.locator('input[name=email]')).toHaveValue(nextEmail);
      await page.evaluate(() => window.dispatchEvent(new Event('test-release-link')));
      await expect(page.locator('html')).toHaveAttribute('data-released-public-link', 'aborted');
      await expect(page).toHaveURL(fixture.controlOrigin + '/invite');
      await expect(page.locator('input[name=email]')).toHaveValue(nextEmail);
      expect(await storedToken(page)).toBe(next.token);
      await acceptFromForm(page);
      await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    } finally { await context.close(); }
  });
}

test('discards a delayed recovery response after opening the next verification link', async () => {
  const owner = await fixture.session('admin');
  async function recovery(role: 'developer' | 'reviewer') {
    const response = await fixture.raw(`${adminPath}/users/${fixture.memberIds[role]}/recovery`,
      { ...owner.headers, ...matchVersion(1) }, 'POST', {
        email: `recovered-${role}@example.test`, currentPassword: admin.password,
      });
    return new URL(result(response, z.strictObject({ url: z.url() })).url);
  }
  const first = await recovery('developer');
  const next = await recovery('reviewer');
  const session = externalAuthStateSchema.parse(JSON.parse((await fixture.raw(sessionPath, owner.headers)).body));
  if (!session.user) throw new Error('Missing the fixture session.');
  const context = await browser.newContext({ locale: 'en-US' });
  const submit = async (page: Page) => {
    await page.getByLabel('New password', { exact: true }).fill(admin.password);
    await page.getByLabel('Repeat password').fill(admin.password);
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  };
  try {
    const page = await context.newPage();
    await holdPublicLinkResponse(page, verifyPath + '/confirm-new', first.hash.slice(1), session);
    await page.goto(first.href);
    await submit(page);
    await expect(page.locator('html')).toHaveAttribute('data-held-public-link', 'true');
    await page.goto(next.href, { waitUntil: 'commit' });
    await expect(page.getByLabel('New password', { exact: true })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('test-release-link')));
    await expect(page.locator('html')).toHaveAttribute('data-released-public-link', 'aborted');
    await expect(page).toHaveURL(fixture.controlOrigin + '/verify-email');
    expect(await storedToken(page, 'helpra-design:public-link:/verify-email')).toBe(next.hash.slice(1));
    await submit(page);
    await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
    expect(await storedToken(page, 'helpra-design:public-link:/verify-email')).toBeNull();
  } finally { await context.close(); }
});

test('submits only one create request for two submits in the same frame', async () => {
  const context = await browser.newContext({ locale: 'en-US' });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let posts = 0;
  try {
    const page = await context.newPage();
    await openPeople(page);
    await page.route('**' + adminInvitations, async route => {
      posts++;
      await held;
      await route.continue();
    });
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    await page.getByLabel('Email · optional').fill('single-flight@example.test');
    await page.locator('form.account-invite-form').evaluate(form => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await expect(page.locator('form.account-invite-form').getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
    await expect.poll(() => posts).toBe(1);
    release();
    await expect(page.getByRole('textbox', { name: 'One-time link' })).toBeVisible();
    await expect(page.locator('.account-invite-row').filter({ hasText: 'single-flight@example.test' })).toHaveCount(1);
    expect(posts).toBe(1);
  } finally { release(); await context.close(); }
});

test('enables submission again after the server rejects creation', async () => {
  const owner = await fixture.session('admin');
  const email = 'already-invited@example.test';
  await issue(fixture, owner.headers, email);
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await openPeople(page);
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const form = page.locator('form.account-invite-form');
    const add = form.getByRole('button', { name: 'Add', exact: true });
    await form.getByLabel('Email · optional').fill(email);
    const rejected = page.waitForResponse(response => response.url().endsWith(adminInvitations) && response.status() === 409);
    await add.click();
    await rejected;
    await expect(add).toBeEnabled();
    await form.getByLabel('Email · optional').fill('corrected-create@example.test');
    await add.click();
    await expect(page.getByRole('textbox', { name: 'One-time link' })).toBeVisible();
  } finally { await context.close(); }
});

test('resends the original link after admin reload with a new message key', async () => {
  const email = 'resend-browser@example.test';
  const owner = await fixture.session('admin');
  const { url, token } = await issue(fixture, owner.headers, email);
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await openPeople(page);
    await page.reload();
    const invite = page.locator('.account-invite-row').filter({ hasText: email });
    await expect(invite).toContainText('mail sent');
    const first = mail.received('invitation', email);
    expect(first?.content).toBe(url);
    await invite.getByRole('button', { name: 'Retry sending email' }).click();
    await expect(page.getByText('The email has been queued.')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => mail.received('invitation', email)?.messageKey).not.toBe(first?.messageKey);
    expect(mail.received('invitation', email)?.content).toBe(url);
    expect((await accept(fixture, token, email)).status).toBe(201);
  } finally { await context.close(); }
});

test('keeps the local link in the tab that issued it after another tab resends it', async () => {
  const email = 'two-tab-resend@example.test';
  const context = await browser.newContext({ locale: 'en-US', permissions: ['clipboard-read', 'clipboard-write'] });
  try {
    const first = await context.newPage();
    await openPeople(first);
    await first.getByRole('button', { name: 'Invite', exact: true }).click();
    await first.getByLabel('Email · optional').fill(email);
    await first.locator('form.account-invite-form').getByRole('button', { name: 'Add', exact: true }).click();
    const link = await first.getByRole('textbox', { name: 'One-time link' }).inputValue();
    const row = first.locator('.account-invite-row').filter({ hasText: email });
    await expect(row).toContainText('mail sent');
    const original = mail.received('invitation', email);
    const other = await context.newPage();
    await other.goto(fixture.controlOrigin + '/settings/people');
    const otherRow = other.locator('.account-invite-row').filter({ hasText: email });
    await otherRow.getByRole('button', { name: 'Retry sending email' }).click();
    await expect(other.getByText('The email has been queued.')).toBeVisible();
    await expect.poll(() => mail.received('invitation', email)?.messageKey).not.toBe(original?.messageKey);
    const resent = mail.received('invitation', email);
    await expect(otherRow).toContainText('mail sent');

    await first.bringToFront();
    const refreshed = first.waitForResponse(response => response.request().method() === 'GET' &&
      new URL(response.url()).pathname === adminInvitations);
    expect((await refreshed).status()).toBe(200);
    await expect(first.getByRole('textbox', { name: 'One-time link' })).toHaveValue(link);
    await row.getByRole('button', { name: 'Copy link' }).click();
    await expect(first.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => first.evaluate(() => navigator.clipboard.readText())).toBe(link);
    await row.getByRole('button', { name: 'Retry sending email' }).click();
    await expect.poll(() => mail.received('invitation', email)?.messageKey).not.toBe(resent?.messageKey);
    expect(mail.received('invitation', email)?.content).toBe(link);
  } finally { await context.close(); }
});

test('a late resend response cannot replace the open confirmation for another recipient', async () => {
  const firstEmail = 'delayed-resend@example.test';
  const secondEmail = 'confirm-target@example.test';
  const owner = await fixture.session('admin');
  const first = await issue(fixture, owner.headers, firstEmail);
  const second = await issue(fixture, owner.headers, secondEmail);
  const context = await browser.newContext({ locale: 'en-US' });
  let releaseRetry = () => {};
  const holdRetry = new Promise<void>(resolve => { releaseRetry = resolve; });
  let retryEntered = () => {};
  const waiting = new Promise<void>(resolve => { retryEntered = resolve; });
  try {
    const page = await context.newPage();
    await openPeople(page);
    const firstRow = page.locator('.account-invite-row').filter({ hasText: firstEmail });
    const secondRow = page.locator('.account-invite-row').filter({ hasText: secondEmail });
    await expect(firstRow).toContainText('mail sent');
    await expect(secondRow).toContainText('mail sent');
    const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'));
    try { db.prepare('UPDATE mail_outbox SET resend_envelope = NULL WHERE subject_ref = ?').run(first.invitation.id); }
    finally { db.close(); }
    const firstRetry = `${adminInvitations}/${first.invitation.id}/retry`;
    await page.route('**' + firstRetry, async route => {
      retryEntered();
      await holdRetry;
      await route.continue();
    });
    await firstRow.getByRole('button', { name: 'Retry sending email' }).click();
    await waiting;
    await secondRow.getByRole('button', { name: 'Copy link' }).click();
    const dialog = page.getByRole('dialog', { name: 'Issue a new link' });
    await expect(dialog).toContainText(secondEmail);
    const finished = page.waitForResponse(response => new URL(response.url()).pathname === firstRetry);
    releaseRetry();
    expect((await finished).status()).toBe(409);
    // The resend button is enabled once its response has been applied by React.
    await expect(firstRow.getByRole('button', { name: 'Retry sending email' })).toBeEnabled();
    await expect(dialog).toContainText(secondEmail);
    await expect(dialog).not.toContainText(firstEmail);
    const rotated = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/rotate'));
    await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
    const response = await rotated;
    expect(new URL(response.url()).pathname).toBe(`${adminInvitations}/${second.invitation.id}/rotate`);
    expect(response.ok()).toBe(true);
    expect((await accept(fixture, first.token, firstEmail)).status).toBe(201);
  } finally {
    releaseRetry();
    await context.close();
  }
});

for (const action of ['rotate', 'revoke'] as const) {
  test(`hides a locally issued link after another session applies ${action}`, async () => {
    const email = `stale-copy-${action}@example.test`;
    const owner = await fixture.session('admin');
    const context = await browser.newContext({ locale: 'en-US', permissions: ['clipboard-read', 'clipboard-write'] });
    let releaseRead = () => {};
    const heldRead = new Promise<void>(resolve => { releaseRead = resolve; });
    try {
      const page = await context.newPage();
      await openPeople(page);
      await page.getByRole('button', { name: 'Invite', exact: true }).click();
      await page.getByLabel('Email · optional').fill(email);
      const issued = page.waitForResponse(response => new URL(response.url()).pathname === adminInvitations &&
        response.request().method() === 'POST');
      await page.locator('form.account-invite-form').getByRole('button', { name: 'Add', exact: true }).click();
      const created = await issued;
      const { invitation, url } = result({ status: created.status(), body: await created.text() }, invitationIssuedSchema);
      const link = page.getByRole('textbox', { name: 'One-time link' });
      await expect(link).toHaveValue(url);
      await page.evaluate(() => navigator.clipboard.writeText('clipboard baseline'));
      // Keep the existing result visible while the copy action waits for a fresh active-list read.
      let startedRead = () => {};
      const reading = new Promise<void>(resolve => { startedRead = resolve; });
      await page.route(`**${adminInvitations}?offset=*`, async route => {
        startedRead();
        await heldRead;
        await route.continue();
      });
      await page.locator('.account-invite-panel').getByRole('button', { name: 'Copy link' }).click();
      await reading;
      await expect(link).toHaveValue(url);
      const endpoint = `${adminInvitations}/${invitation.id}`;
      const headers = { ...owner.headers, ...matchVersion(invitation.version) };
      const change = action === 'rotate' ? await fixture.raw(endpoint + '/rotate', headers, 'POST', {})
        : await fixture.raw(endpoint, headers, 'DELETE', {});
      expect(change.status).toBe(200);
      releaseRead();
      await expect(link).toHaveCount(0);
      const row = page.locator('.account-invite-row').filter({ hasText: email });
      if (action === 'revoke') await expect(row).toHaveCount(0);
      else {
        await row.getByRole('button', { name: 'Copy link' }).click();
        await expect(page.getByRole('dialog', { name: 'Issue a new link' })).toContainText(email);
      }
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('clipboard baseline');
    } finally {
      releaseRead();
      await context.close();
    }
  });
}

test('warns before replacing a legacy sent link and leaves it working on cancel', async () => {
  const email = 'legacy-browser@example.test';
  const owner = await fixture.session('admin');
  const { invitation, token } = await issue(fixture, owner.headers, email);
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await openPeople(page);
    const invite = page.locator('.account-invite-row').filter({ hasText: email });
    await expect(invite).toContainText('mail sent');
    const db = new DatabaseSync(path.join(fixture.stateDir, 'design.sqlite'));
    try { db.prepare('UPDATE mail_outbox SET resend_envelope = NULL WHERE subject_ref = ?').run(invitation.id); }
    finally { db.close(); }
    await invite.getByRole('button', { name: 'Retry sending email' }).click();
    const dialog = page.getByRole('dialog', { name: 'Issue a new link' });
    await expect(dialog).toContainText('The previous link will stop working.');
    await expect(dialog.getByRole('button', { name: 'Issue and send' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect((await accept(fixture, token, email)).status).toBe(201);
  } finally { await context.close(); }
});
