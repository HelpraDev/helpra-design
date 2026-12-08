import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { z } from 'zod';
import { commentSubmissionTime, submissionClockAhead, submissionClockDetailsSchema } from '../../src/contracts/comment-submission.js';
import { editorEventPath } from '../../src/contracts/external-editor-events.js';
import { createThreadInputSchema, type CreateThreadInput } from '../../src/contracts/review.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { desktopBoard, openComment, saveCommentLocally } from './agent-delivery-steps.js';

function post(page: Page, name: string) {
  return page.waitForResponse(response => response.url().endsWith('/' + name) && response.request().method() === 'POST');
}

function hideResponseDate() {
  const get = Headers.prototype.get;
  Headers.prototype.get = function (this: Headers, name) {
    return name.toLowerCase() === 'date' ? null : get.call(this, name);
  };
}

function moveBrowserClockForward(minutes: number) {
  const now = Date.now.bind(Date);
  Date.now = () => now() + minutes * 60_000;
}

function expireAttachment(fixture: ExternalEditorFixture) {
  const database = new DatabaseSync(join(fixture.stateDir, externalStateFiles.database));
  try {
    return database.prepare("UPDATE resource_grants SET expires_at = ? WHERE access_kind = 'staged-attachment' AND wc_id = ?")
      .run(Date.now() - 1000, fixture.a.workingCopyId).changes;
  } finally { database.close(); }
}

async function openExternalDraft(page: Page, fixture: ExternalEditorFixture) {
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  const params = new URLSearchParams({ workingCopyId: fixture.a.workingCopyId, canvasId: 'canvas-landing', artboardId: desktopBoard });
  await page.goto(`${fixture.controlOrigin}/?${params}`);
  await page.getByLabel('Email', { exact: true }).fill(fixtureEmail('designer'));
  await page.getByLabel(/^(Password|Пароль)$/).fill(admin.password);
  await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click();
  return openComment(page);
}

test('an expired external upload is restaged from the editable draft on the next save', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    const { workingCopyId } = fixture.a;
    const composer = await openExternalDraft(page, fixture);
    const body = composer.getByRole('textbox', { name: /^(Comment text|Текст комментария)$/ });
    const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#5a8e74' } }).png().toBuffer();
    await body.fill('Keep this draft');
    const uploaded = post(page, 'design_upload_review_attachment');
    await composer.locator('input[type=file]').setInputFiles({ name: 'reference.png', mimeType: 'image/png', buffer: image });
    expect((await uploaded).status()).toBe(200);
    const preview = composer.locator('.review-attachment-preview-btn');
    await expect(preview).toBeVisible();
    expect(expireAttachment(fixture)).toBe(1);

    const refused = post(page, 'design_create_comment');
    await saveCommentLocally(page, composer);
    const first = await refused;
    expect(first.status()).toBe(409);
    expect(await first.json()).toMatchObject({ ok: false, error: { code: 'submission_not_saved' } });
    await expect(body).toBeEditable();
    await expect(body).toHaveValue('Keep this draft');
    await expect(preview).toBeVisible();
    await body.fill('Keep this draft and attachment');

    const renewed = post(page, 'design_upload_review_attachment');
    const accepted = post(page, 'design_create_comment');
    await saveCommentLocally(page, composer);
    expect((await renewed).status()).toBe(200);
    const second = await accepted;
    expect(second.status()).toBe(200);
    const attempt = createThreadInputSchema.parse(first.request().postDataJSON());
    const retry = createThreadInputSchema.parse(second.request().postDataJSON());
    expect(retry.submissionId).toBeDefined();
    expect(retry.submissionId).not.toBe(attempt.submissionId);
    expect(retry.attachmentIds).toEqual(attempt.attachmentIds);
    await expect(composer).toBeHidden();

    const { headers } = await fixture.session('designer');
    const { threads } = await fixture.success('design_list_comments', { workingCopyId }, headers);
    expect(threads).toHaveLength(1);
    expect(threads[0]?.thread.messages[0]).toMatchObject({
      body: 'Keep this draft and attachment',
      attachments: [{ fileName: 'reference.png', sha256: createHash('sha256').update(image).digest('hex') }],
    });
  } finally {
    await browser.close();
    await fixture.close();
  }
});

test('a fresh draft uses the persisted timestamp cutoff after a clock rewind', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const { workingCopyId, rootPath } = fixture.a;
    // A valid journal from a clock that has since moved backwards.
    const rejectThrough = Date.now() + 25 * 60 * 60 * 1000;
    const directory = join(rootPath, '.system/review/comment-submissions');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'rejections.json'), JSON.stringify({ rejectThrough, legacyClosed: false, entries: [] }));

    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    const composer = await openExternalDraft(page, fixture);
    const body = composer.getByRole('textbox');
    await body.fill('Keep the draft after clock rewind');
    const refused = post(page, 'design_create_comment');
    await saveCommentLocally(page, composer);
    const first = await refused;
    expect(first.status()).toBe(409);
    expect(await first.json()).toMatchObject({ ok: false, error: {
      code: 'submission_not_saved', details: { nextSubmissionTime: rejectThrough + 1 },
    } });
    await expect(body).toBeEditable();
    await expect(body).toHaveValue('Keep the draft after clock rewind');

    const bytes = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#5a8e74' } }).png().toBuffer();
    const uploaded = post(page, 'design_upload_review_attachment');
    await composer.locator('input[type=file]').setInputFiles({ name: 'cutoff.png', mimeType: 'image/png', buffer: bytes });
    const dated = await uploaded;
    expect(dated.status()).toBe(200);
    expect(Date.parse(await dated.headerValue('date') ?? '')).toBeLessThan(rejectThrough);
    await expect(composer.locator('.review-attachment-preview-btn')).toBeVisible();

    const accepted = post(page, 'design_create_comment');
    await saveCommentLocally(page, composer);
    const second = await accepted;
    expect(second.status()).toBe(200);
    const fresh = createThreadInputSchema.parse(second.request().postDataJSON());
    expect(commentSubmissionTime(fresh.submissionId ?? '')).toBe(rejectThrough + 1);
    await expect(composer).toBeHidden();

    const { headers } = await fixture.session('designer');
    const refusedInput = createThreadInputSchema.parse(first.request().postDataJSON());
    expect((await fixture.op('design_create_comment', refusedInput, headers)).status).toBe(409);
    const { threads } = await fixture.success('design_list_comments', { workingCopyId }, headers);
    expect(threads.map(({ thread }) => thread.messages[0]?.body)).toEqual(['Keep the draft after clock rewind']);

    await page.locator('.canvas-thread-popup').getByRole('button', { name: 'Close comment', exact: true }).click();
    const nextDraft = await openComment(page, 'Explore the product');
    await nextDraft.getByRole('textbox').fill('Another draft');
    const nextSaved = post(page, 'design_create_comment');
    await saveCommentLocally(page, nextDraft);
    expect((await nextSaved).status()).toBe(200);
  } finally {
    await browser.close();
    await fixture.close();
  }
});

for (const lostResponse of [false, true]) {
  test(lostResponse ? 'a lost response and confirmed clock rejection renew an expired attachment before saving'
    : 'a comment draft recovers with the browser clock five minutes ahead', async () => {
    const fixture = await externalEditorFixture({ tls: true });
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      await page.addInitScript(hideResponseDate);
      await page.addInitScript(moveBrowserClockForward, 5);
      const composer = await openExternalDraft(page, fixture);
      const body = composer.getByRole('textbox');
      await body.fill('Keep the draft with a fast browser clock');

      const { headers } = await fixture.session('designer');
      let lostAttempt: CreateThreadInput | undefined;
      if (lostResponse) {
        const bytes = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#5a8e74' } }).png().toBuffer();
        const upload = post(page, 'design_upload_review_attachment');
        await composer.locator('input[type=file]').setInputFiles({ name: 'clock.png', mimeType: 'image/png', buffer: bytes });
        expect((await upload).status()).toBe(200);
        let upstreamStatus: number | undefined;
        await page.route('**/design_create_comment', async route => {
          const input = createThreadInputSchema.parse(route.request().postDataJSON());
          upstreamStatus = (await fixture.op('design_create_comment', input, headers)).status;
          await route.fulfill({ status: 502, json: { ok: false, error: { code: 'bad_gateway', message: 'Lost upstream response' } } });
        }, { times: 1 });
        const lost = post(page, 'design_create_comment');
        await saveCommentLocally(page, composer);
        const response = await lost;
        expect(response.status()).toBe(502);
        expect(upstreamStatus).toBe(400);
        lostAttempt = createThreadInputSchema.parse(response.request().postDataJSON());
        await expect(composer.getByText('The service did not confirm the save. Try sending again.')).toBeVisible();
        await expect(body).not.toBeEditable();
        expect(expireAttachment(fixture)).toBe(1);
      }

      const refused = post(page, 'design_create_comment');
      await saveCommentLocally(page, composer);
      const first = await refused;
      expect(first.status()).toBe(400);
      const { error } = z.object({ error: z.object({ code: z.literal(submissionClockAhead), details: submissionClockDetailsSchema }) })
        .parse(await first.json());
      const ahead = createThreadInputSchema.parse(first.request().postDataJSON());
      expect(error.details.retired).toBe(true);
      if (lostAttempt) expect(ahead).toEqual(lostAttempt);
      expect(commentSubmissionTime(ahead.submissionId ?? '')).toBeGreaterThan(error.details.serverTime + 4 * 60_000);
      await expect(composer.getByText('Your browser clock differs from the service clock. Try sending again.')).toBeVisible();
      await expect(body).toBeEditable();
      await expect(body).toHaveValue('Keep the draft with a fast browser clock');
      if (lostResponse) {
        await expect(composer.locator('.review-attachment-preview-btn')).toBeVisible();
        await body.fill('Keep the edited draft and its attachment');
      }

      let renewalStatus: number | undefined;
      if (lostResponse) page.on('response', response => {
        if (response.url().endsWith('/design_upload_review_attachment') && response.request().method() === 'POST') {
          renewalStatus = response.status();
        }
      });
      const accepted = post(page, 'design_create_comment');
      await saveCommentLocally(page, composer);
      const second = await accepted;
      expect(second.status()).toBe(200);
      if (lostResponse) expect(renewalStatus).toBe(200);
      const fresh = createThreadInputSchema.parse(second.request().postDataJSON());
      expect(fresh.submissionId).not.toBe(ahead.submissionId);
      expect(fresh.attachmentIds).toEqual(ahead.attachmentIds);
      expect(commentSubmissionTime(fresh.submissionId ?? '')).toBeGreaterThanOrEqual(error.details.serverTime);
      expect(commentSubmissionTime(fresh.submissionId ?? '')).toBeLessThan(await page.evaluate(() => Date.now()) - 4 * 60_000);
      await expect(composer).toBeHidden();
      const { threads } = await fixture.success('design_list_comments', { workingCopyId: fixture.a.workingCopyId }, headers);
      expect(threads).toHaveLength(1);
      expect(threads[0]?.thread.messages[0]).toMatchObject(lostResponse
        ? { body: 'Keep the edited draft and its attachment', attachments: [{ fileName: 'clock.png' }] }
        : { body: 'Keep the draft with a fast browser clock' });
    } finally {
      await browser.close();
      await fixture.close();
    }
  });
}

for (const atStartup of [true, false]) {
  test(`the first comment uses server time with the browser clock twenty minutes ahead ${atStartup ? 'at startup' : 'after a jump'}`, async () => {
    const fixture = await externalEditorFixture({ tls: true });
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      if (atStartup) await page.addInitScript(moveBrowserClockForward, 20);
      const composer = await openExternalDraft(page, fixture);
      await composer.getByRole('textbox').fill('Save on the first attempt');
      if (!atStartup) await page.evaluate(moveBrowserClockForward, 20);
      const accepted = post(page, 'design_create_comment');
      await saveCommentLocally(page, composer);
      const response = await accepted;
      expect(response.status()).toBe(200);
      const input = createThreadInputSchema.parse(response.request().postDataJSON());
      expect(Math.abs((commentSubmissionTime(input.submissionId ?? '') ?? 0) - Date.now())).toBeLessThan(30_000);
      await expect(composer).toBeHidden();
    } finally {
      await browser.close();
      await fixture.close();
    }
  });
}

for (const lostResponse of [false, true]) {
  test(`a clock advisory without retirement ${lostResponse ? 'preserves the key after a lost response' : 'unlocks a fresh draft with no Date header'}`, async () => {
    const fixture = await externalEditorFixture({ tls: true });
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      await page.addInitScript(hideResponseDate);
      const composer = await openExternalDraft(page, fixture);
      const body = composer.getByRole('textbox');
      const text = 'Keep my comment after the clock jumps';
      await body.fill(text);
      await page.evaluate(moveBrowserClockForward, 20);
      let prior: CreateThreadInput | undefined;
      if (lostResponse) {
        await page.route('**/design_create_comment', route => route.fulfill({
          status: 502, json: { ok: false, error: { code: 'bad_gateway', message: 'Lost upstream response' } },
        }), { times: 1 });
        const lost = post(page, 'design_create_comment');
        await saveCommentLocally(page, composer);
        const uncertain = await lost;
        expect(uncertain.status()).toBe(502);
        prior = createThreadInputSchema.parse(uncertain.request().postDataJSON());
        await expect(body).not.toBeEditable();
      }

      const refused = post(page, 'design_create_comment');
      await saveCommentLocally(page, composer);
      const response = await refused;
      expect(response.status()).toBe(400);
      const { error } = z.object({ error: z.object({ code: z.literal(submissionClockAhead), details: submissionClockDetailsSchema }) })
        .parse(await response.json());
      expect(error.details.retired).toBeUndefined();
      const ahead = createThreadInputSchema.parse(response.request().postDataJSON());
      expect(commentSubmissionTime(ahead.submissionId ?? '')).toBeGreaterThan(error.details.serverTime + 19 * 60_000);
      await expect(body).toHaveValue(text);
      if (prior) {
        expect(ahead).toEqual(prior);
        await expect(body).not.toBeEditable();
        const repeated = post(page, 'design_create_comment');
        await saveCommentLocally(page, composer);
        const retry = await repeated;
        expect(retry.status()).toBe(400);
        expect(createThreadInputSchema.parse(retry.request().postDataJSON())).toEqual(prior);
      } else {
        await expect(body).toBeEditable();
        const accepted = post(page, 'design_create_comment');
        await saveCommentLocally(page, composer);
        const saved = await accepted;
        expect(saved.status()).toBe(200);
        const fresh = createThreadInputSchema.parse(saved.request().postDataJSON());
        expect(fresh.submissionId).not.toBe(ahead.submissionId);
        expect(commentSubmissionTime(fresh.submissionId ?? '')).toBeGreaterThanOrEqual(error.details.serverTime);
        await expect(composer).toBeHidden();
      }
      const { headers } = await fixture.session('designer');
      const { threads } = await fixture.success('design_list_comments', { workingCopyId: fixture.a.workingCopyId }, headers);
      expect(threads.map(({ thread }) => thread.messages[0]?.body)).toEqual(prior ? [] : [text]);
    } finally {
      await browser.close();
      await fixture.close();
    }
  });
}

test('a fresh HTTP Date supersedes a clock advisory while the comment list body is pending', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await page.addInitScript(() => {
      const send = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await send(...args);
        const state = document.documentElement.dataset;
        if (!state.clockRefresh) return response;
        if (state.clockRefresh === 'armed' && response.url.endsWith('/design_list_comments') && response.ok) {
          state.clockRefresh = 'received';
          const read = response.json.bind(response);
          response.json = async () => {
            state.clockRefresh = 'pending';
            await new Promise<void>(resolve => addEventListener('release-comment-list', () => resolve(), { once: true }));
            return read();
          };
        } else {
          // Only the held response publishes the fresh clock sample.
          const headers = new Headers(response.headers);
          headers.delete('Date');
          Object.defineProperty(response, 'headers', { value: headers });
        }
        return response;
      };
    });
    const events = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === editorEventPath && url.searchParams.getAll('workingCopyIds').includes(fixture.a.workingCopyId) && response.ok();
    });
    const composer = await openExternalDraft(page, fixture);
    await events;
    const body = composer.getByRole('textbox');
    await body.fill('Keep my draft after the service clock moves back');
    // Replay the last response from before the rewind. Subsequent requests go to the TLS fixture on the current clock.
    const beforeRewind = Date.now() + 20 * 60_000;
    await page.evaluate(() => { document.documentElement.dataset.clockRefresh = 'waiting-for-advisory'; });
    await page.route('**/design_create_comment', route => route.fulfill({
      status: 400, json: { ok: false, error: {
        code: submissionClockAhead, message: 'Browser clock ahead', details: { serverTime: beforeRewind, retired: true },
      } },
    }), { times: 1 });
    const refused = post(page, 'design_create_comment');
    await saveCommentLocally(page, composer);
    expect((await refused).status()).toBe(400);
    await expect(composer.getByText('Your browser clock differs from the service clock. Try sending again.')).toBeVisible();
    await expect(body).toBeEditable();

    const refresh = post(page, 'design_list_comments');
    await page.evaluate(() => { document.documentElement.dataset.clockRefresh = 'armed'; });
    fixture.editor.workspace.notifyReviewChanged({ workingCopyId: fixture.a.workingCopyId, action: 'updated' });
    await fixture.editor.recheckCredentials();
    const fresh = await refresh;
    expect(fresh.status()).toBe(200);
    expect(await fresh.headerValue('cache-control')).toContain('no-store');
    const serverTime = Date.parse(await fresh.headerValue('date') ?? '');
    expect(beforeRewind - serverTime).toBeGreaterThan(19 * 60_000);
    const root = page.locator('html');
    await expect(root).toHaveAttribute('data-clock-refresh', 'pending');

    try {
      const accepted = post(page, 'design_create_comment');
      await saveCommentLocally(page, composer);
      const saved = await accepted;
      expect(saved.status()).toBe(200);
      const input = createThreadInputSchema.parse(saved.request().postDataJSON());
      expect(Math.abs((commentSubmissionTime(input.submissionId ?? '') ?? 0) - serverTime)).toBeLessThan(30_000);
      await expect(composer).toBeHidden();
      await expect(root).toHaveAttribute('data-clock-refresh', 'pending');
    } finally {
      await page.evaluate(() => {
        delete document.documentElement.dataset.clockRefresh;
        dispatchEvent(new Event('release-comment-list'));
      });
    }
    const { headers } = await fixture.session('designer');
    const { threads } = await fixture.success('design_list_comments', { workingCopyId: fixture.a.workingCopyId }, headers);
    expect(threads.map(({ thread }) => thread.messages[0]?.body)).toEqual(['Keep my draft after the service clock moves back']);
  } finally {
    await browser.close();
    await fixture.close();
  }
});
