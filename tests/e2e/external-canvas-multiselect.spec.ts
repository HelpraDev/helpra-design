import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import sharp from 'sharp';
import { z } from 'zod';
import { signIn } from '../fixtures/external-account-browser.js';
import { bridgeCli, bridgeCliEnv, orcaCliFixture } from '../fixtures/external-bridge-cli.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { issuePat } from '../fixtures/external-oauth.js';
import { board, boardPositions, boards, dragGroup, openGroupMenu, selectPage, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { revisionSchema } from '../../src/contracts/common.js';

let fx: ExternalEditorFixture;
let browser: Browser;
const workflowApi = '**/api/operations/design_get_artboard_workflow';
const revisionResponse = z.object({ data: z.object({ contentRevision: revisionSchema }) });

async function settleLayout(page: Page, action: () => Promise<void>) {
  const saved = page.waitForResponse('**/api/operations/design_batch_topology');
  const revision = saved.then(async response => {
    expect(response.ok()).toBe(true);
    return revisionResponse.parse(await response.json()).data.contentRevision;
  });
  // Wait for the workflow read for this undoable edit before the next visibility change.
  const review = page.waitForResponse(async response => response.url().endsWith('/design_get_artboard_workflow')
    && response.ok() && revisionResponse.parse(await response.json()).data.contentRevision === await revision);
  await action();
  await Promise.all([revision, review]);
}

test.beforeAll(async () => {
  fx = await externalEditorFixture({ tls: true });
  browser = await fx.launchBrowser();
});
test.afterAll(async () => { await browser?.close(); await fx?.close(); });

test('external applies whole groups and restores the same previews without stale grants', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const { workingCopyId } = fx.a;
  const url = `${fx.controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId: 'canvas-landing', pageId: 'page-landing' })}`;
  try {
    await setCanvasPreferences(page, 'dark', 'ru');
    await signIn(page, fx.controlOrigin, fixtureEmail('designer'), admin.password, 'ru');
    await page.goto(url);
    await expect(boards(page)).toHaveCount(2);
    const desktop = board(page, 'artboard-landing-desktop');
    const heading = desktop.frameLocator('iframe').getByRole('heading', { name: 'Good work starts with a clear space.' });
    await expect(heading).toBeVisible();
    const oldGrant = await desktop.locator('iframe').getAttribute('src');
    const camera = await page.locator('.canvas-space').getAttribute('style');
    const initial = await boardPositions(boards(page));
    await selectPage(page, 2);
    await settleLayout(page, () => dragGroup(page, 50, 60));
    await expect.poll(() => boardPositions(boards(page))).not.toEqual(initial);
    await settleLayout(page, () => page.keyboard.press('Control+z'));
    await expect.poll(() => boardPositions(boards(page))).toEqual(initial);
    await settleLayout(page, () => page.keyboard.press('Control+y'));
    await expect.poll(() => boardPositions(boards(page))).not.toEqual(initial);
    await expect(page.locator('main.editor-center')).toHaveAttribute('aria-busy', 'false');
    const moved = await boardPositions(boards(page));
    const missing: string[] = [];
    page.on('response', response => {
      if (response.status() === 404 && [fx.controlOrigin, fx.previewOrigin].includes(new URL(response.url()).origin)) missing.push(response.url());
    });
    await selectPage(page, 2);
    const removal = page.waitForResponse(response => response.url().endsWith('/design_batch_topology')
      && response.request().method() === 'POST');
    await page.keyboard.press('Backspace');
    expect((await removal).ok()).toBe(true);
    await expect(boards(page)).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Удалено 2 макета' })).toBeVisible();
    const reloadedReview = page.waitForResponse(workflowApi);
    await page.reload();
    expect((await reloadedReview).ok()).toBe(true);
    await expect(page.locator('.workspace')).toBeVisible();
    await page.keyboard.press('Control+z');
    await expect(boards(page)).toHaveCount(2);
    await expect.poll(() => boardPositions(boards(page))).toEqual(moved);
    await expect(heading).toBeVisible();
    await expect(desktop.locator('iframe')).not.toHaveAttribute('src', oldGrant ?? '');
    await page.keyboard.press('Control+y');
    await expect(boards(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'На холсте пока нет макетов' })).toBeVisible();
    await page.locator('.workspace').focus();
    await page.keyboard.press('Control+z');
    await expect(heading).toBeVisible();
    await expect(page.locator('.canvas-space')).toHaveAttribute('style', camera ?? '');
    expect(missing).toEqual([]);
  } finally { await context.close(); }
});

test('external permissions and a single task delivered through the owner’s Orca bridge', async () => {
  const owner = await fx.session('designer');
  const pat = await issuePat(fx, owner, 'Canvas task test bridge', ['read', 'review']);
  const local = path.join(fx.directory, 'multiselect-client');
  const orca = await orcaCliFixture(path.join(local, 'orca'), fx.controlOrigin);
  await orca.configure({ workingCopyId: fx.a.workingCopyId });
  const env = bridgeCliEnv(fx, local, { ...orca.env, DESIGN_T3_ENABLED: '0', TEST_BRIDGE_PAT: pat.secret });
  const worker = bridgeCli(fx, env, ['--device-name', 'Canvas task workstation', '--pat-env', 'TEST_BRIDGE_PAT']);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const other = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const readContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const [page, review] = await Promise.all([context.newPage(), other.newPage()]);
    await setCanvasPreferences(page, 'light', 'en');
    await setCanvasPreferences(review, 'light', 'en');
    const { workingCopyId } = fx.a;
    const url = `${fx.controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId: 'canvas-landing', pageId: 'page-landing' })}`;
    await signIn(page, fx.controlOrigin, fixtureEmail('designer'), admin.password);
    await page.goto(url);
    await expect(page.getByTestId('ide-status-indicator')).toHaveAttribute('data-ide-status', 'detected');
    await selectPage(page, 2);
    const menu = await openGroupMenu(page);
    await menu.getByRole('menuitem', { name: 'Send to agent (2)…' }).click();
    const form = page.getByRole('dialog', { name: 'Send to agent' });
    await expect(form).toBeVisible();
    await form.locator('.compact-recipient > button').click();
    await page.getByTestId('agent-target-picker').getByRole('radio', { name: /Orca Local review chat/ }).click();
    await expect(form.locator('.agent-target-label')).toHaveText('Orca · Local review chat');
    await form.getByRole('textbox').fill('Compare both screens and adjust the header.');
    const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#bf7958' } }).png().toBuffer();
    await form.locator('input[type=file]').setInputFiles({ name: 'header.png', mimeType: 'image/png', buffer: png });
    await expect(form.getByAltText('header.png')).toBeVisible();
    const dispatch = page.waitForResponse(response => response.url().endsWith('/canvas-tasks') && response.request().method() === 'POST');
    await form.getByRole('button', { name: 'Send (2)' }).click();
    const outcome = await dispatch;
    expect(outcome.ok(), `Canvas task admission returned ${outcome.status()}`).toBe(true);
    await expect(form).toBeHidden();
    await expect.poll(async () => (await orca.sends()).length).toBe(1);
    const [sent] = await orca.sends();
    if (!sent) throw new Error('The Orca adapter did not receive a message.');
    const { body } = sent;
    expect(body).toContain('Compare both screens and adjust the header.');
    expect(body).toContain('artboardId=artboard-landing-desktop');
    expect(body).toContain('artboardId=artboard-landing-mobile');
    expect(body).not.toMatch(/base64|data:image/);
    const attachment = /Files: `([^`]+)`/.exec(body)?.[1];
    if (!attachment) throw new Error('The Orca adapter did not receive an image path.');
    expect(await readFile(attachment)).toEqual(png);

    await signIn(review, fx.controlOrigin, fixtureEmail('client'), admin.password);
    await review.goto(url);
    await selectPage(review, 2);
    const readGroup = await openGroupMenu(review);
    for (const name of ['Delete (2)', 'Clone (2)', 'Move to page']) await expect(readGroup.getByText(name, { exact: true })).toHaveCount(0);
    await expect(readGroup.getByRole('menuitemradio', { name: 'Approved' })).toBeVisible();
    await readGroup.getByRole('menuitem', { name: 'Copy links (2)' }).click();
    expect((await review.evaluate(() => navigator.clipboard.readText())).split('\n')).toHaveLength(2);
    await review.keyboard.press('Delete');
    await expect(boards(review)).toHaveCount(2);
    await (await openGroupMenu(review)).getByRole('menuitemradio', { name: 'Approved' }).click();
    await expect((await openGroupMenu(review)).getByRole('menuitemradio', { name: 'Approved' })).toHaveAttribute('aria-checked', 'true');

    const reader = await readContext.newPage();
    await setCanvasPreferences(reader, 'light', 'en');
    await signIn(reader, fx.controlOrigin, fixtureEmail('reviewer'), admin.password);
    await reader.goto(url);
    await selectPage(reader, 2);
    const approvalOnly = await openGroupMenu(reader);
    await expect(approvalOnly.getByRole('menuitemradio', { name: 'Approved' })).toBeVisible();
    await expect(approvalOnly.getByRole('menuitem', { name: 'Send to agent (2)…' })).toHaveCount(0);
    await expect(approvalOnly.getByRole('menuitem', { name: 'Copy links (2)' })).toBeVisible();
  } finally { await Promise.all([worker.close(), context.close(), other.close(), readContext.close()]); }
});
