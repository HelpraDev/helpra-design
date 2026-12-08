import { externalMcp } from '../fixtures/external-mcp.js';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Browser } from '@playwright/test';
import sharp from 'sharp';
import { admin } from '../fixtures/external-network.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { signIn, verifyAccountUi } from '../fixtures/external-account-browser.js';
import { bridgeCli, bridgeCliEnv, orcaCliFixture } from '../fixtures/external-bridge-cli.js';
import { issuePat } from '../fixtures/external-oauth.js';
import { receipts } from '../fixtures/external-bridge.js';
import { alpha, beta, t3Fixture } from '../fixtures/t3code.js';
import { captureReview } from '../ui/review-screenshots.js';
import { desktopBoard, openComment, openPencilComposer, saveComment, sendCommentNow, t3Target } from './agent-delivery-steps.js';
import { threadSchema } from './comments.js';
import { openIdeStatus, verifyIdeStatusThemes } from './ide-status-steps.js';

let fx: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fx = await externalEditorFixture({ tls: true });
  browser = await fx.launchBrowser();
});
test.afterAll(async () => {
  await browser?.close();
  await fx?.close();
});

test('A08 matches both themes with profile, language, and the accessible bridge command', async ({}, info) => {
  const sample = await fx.session('admin');
  for (const [copy, canvasId] of [[fx.a, 'canvas-landing'], [fx.a, 'canvas-admin'], [fx.b, 'canvas-app'], [fx.b, 'canvas-admin']] as const) {
    await fx.success('design_touch_recent', { kind: 'canvas', workingCopyId: copy.workingCopyId, canvasId }, sample.headers);
  }
  const context = await browser.newContext({ colorScheme: 'dark', locale: 'ru-RU', viewport: { width: 1440, height: 1000 },
    permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const command = 'helpra-design bridge --origin ' + fx.controlOrigin;
  const dot = page.getByTestId('ide-status-indicator');
  const profile = page.getByTestId('home-account-trigger');
  const popup = page.getByTestId('ide-picker-popover');
  try {
    await signIn(page, fx.controlOrigin, admin.email, admin.password, 'ru');
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await expect(page.locator('.recent-card')).toHaveCount(new Set([fx.a.projectId, fx.b.projectId]).size);
    await expect(profile).toContainText(admin.name);
    await expect(profile).toContainText(admin.email);
    await expect(profile.locator('.account-avatar')).toHaveCSS('width', '32px');
    await expect(dot).toHaveAccessibleName('IDE не подключена');
    await verifyAccountUi(page, 1440, 'dark');
    await expect(dot.locator('.service-dot')).toHaveCSS('background-color', 'rgb(238, 115, 95)');
    await dot.hover();
    await expect(popup).toContainText(command);
    await page.screenshot({ path: info.outputPath('a08-dark-ru-offline.png'), animations: 'disabled' });
    await page.mouse.move(20, 200);
    await expect(popup).toBeHidden();
    await dot.click();
    await popup.getByRole('button', { name: 'Копировать команду' }).click();
    await expect(popup.getByRole('status')).toHaveText('Команда скопирована');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
    await page.keyboard.press('Escape');
    await expect(dot).toBeFocused();
    await expect(popup).toBeHidden();
    await profile.click();
    await expect(page.getByRole('link', { name: 'Настройки', exact: true })).toHaveAttribute('href', '/settings/profile');
    await expect(page.getByRole('button', { name: 'Выйти', exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('a08-dark-ru-profile.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Переключить на светлую тему', exact: true }).click();
    await verifyAccountUi(page, 1440, 'light');
    await expect(page.getByRole('button', { name: 'Добавить', exact: true })).toHaveCSS('color', 'rgb(255, 255, 255)');
    await page.getByRole('button', { name: /Язык.*RU/ }).click();
    await page.getByRole('button', { name: 'English', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('button', { name: 'MCP settings' })).toBeVisible();
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Clone', exact: true }).click();
    const clone = page.getByRole('dialog');
    await expect(clone.getByRole('combobox', { name: 'Source project' })).toBeVisible();
    await expect(clone.locator('select, [title]:not([title=""])')).toHaveCount(0);
    await clone.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dot).toHaveAccessibleName('No IDE connected');
    await expect(dot.locator('.service-dot')).toHaveCSS('background-color', 'rgb(177, 70, 57)');
    await page.keyboard.press('Tab');
    await dot.focus();
    await expect(popup).toContainText('No active IDEs detected');
    await dot.press('Enter');
    await expect(popup.getByRole('button', { name: 'Copy command' })).toBeFocused();
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', { value: () => Promise.reject(new Error('Clipboard denied')) });
    });
    await popup.getByRole('button', { name: 'Copy command' }).click();
    await expect(popup.getByRole('status')).toHaveText('Select and copy the command manually.');
    await page.screenshot({ path: info.outputPath('a08-light-en-offline.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await profile.click();
    await page.screenshot({ path: info.outputPath('a08-light-en-profile.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await verifyAccountUi(page, 390, 'light');
    await expect(profile).toBeInViewport({ ratio: 1 });
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await expect(page).toHaveURL(fx.controlOrigin + '/settings/profile');
    await expect(page.getByRole('heading', { name: 'Profile', exact: true })).toBeVisible();
    await page.goto(fx.controlOrigin);
    await profile.click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in to Helpra Design' })).toBeVisible();
  } finally { await context.close(); }
});

test('delivers C02 drawings from the selected project to the owner’s Orca and T3 Code without moving the camera', async ({}, info) => {
  const owner = await fx.session('designer');
  const pat = await issuePat(fx, owner, 'C02 test bridge', ['read', 'review']);
  const local = path.join(fx.directory, 'c02-client');
  const root = path.join(local, 'local T3 checkout');
  await mkdir(root, { recursive: true });
  const [orca, t3] = await Promise.all([orcaCliFixture(path.join(local, 'orca'), fx.controlOrigin), t3Fixture(local)]);
  await Promise.all([orca.configure({ workingCopyId: fx.a.workingCopyId }), t3.configure({ omit: [beta] })]);
  const env = bridgeCliEnv(fx, local, { ...t3.env, ...orca.env, TEST_BRIDGE_PAT: pat.secret });
  const bind = await bridgeCli(fx, env, ['--working-copy', fx.a.workingCopyId, '--root', root, '--pat-env', 'TEST_BRIDGE_PAT'], ['bind']).exited;
  expect(bind.code, bind.stderr).toBe(0);
  const context = await browser.newContext({ colorScheme: 'light', locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  const otherContext = await browser.newContext({ colorScheme: 'dark', locale: 'en-US' });
  const worker = bridgeCli(fx, env, ['--device-name', 'C02 personal workstation', '--pat-env', 'TEST_BRIDGE_PAT']);
  try {
    const [page, other] = await Promise.all([context.newPage(), otherContext.newPage()]);
    await signIn(page, fx.controlOrigin, fixtureEmail('designer'), admin.password);
    await signIn(other, fx.controlOrigin, fixtureEmail('client'), admin.password);
    const dot = page.getByTestId('ide-status-indicator');
    await expect(dot).toHaveAttribute('data-ide-status', 'detected');
    await expect(dot.locator('.service-dot')).toHaveCSS('background-color', 'rgb(57, 118, 77)');
    await expect(other.getByTestId('ide-status-indicator')).toHaveAccessibleName('No IDE connected');
    const picker = await openIdeStatus(page, ['Orca', 'T3 Code']);
    await expect(picker.getByText('project-alpha', { exact: true })).toHaveCount(0);
    await expect(picker.getByText('project-beta', { exact: true })).toHaveCount(0);
    await picker.getByRole('radio', { name: 'Orca', exact: true }).click();
    await expect(picker).toBeHidden();
    await page.screenshot({ path: info.outputPath('a08-light-en-connected.png') });

    const canvas = fx.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: fx.a.workingCopyId, artboardId: desktopBoard });
    await verifyIdeStatusThemes(page, info, 'external', fx.controlOrigin, canvas, 'Orca');

    for (const provider of ['Orca', 'T3 Code'] as const) {
      const composer = await openPencilComposer(page);
      if (provider === 'T3 Code') {
        await composer.getByRole('button', { name: 'Choose thread' }).click();
        const choice = page.getByTestId('agent-target-picker');
        const row = t3Target(choice, alpha);
        await row.focus();
        await row.press('Enter');
        await expect(choice).toBeHidden();
      }
      const body = `C02 delivery to ${provider}`;
      await composer.getByRole('textbox').fill(body);
      const creating = page.waitForResponse('**/api/operations/design_create_comment');
      await sendCommentNow(composer);
      const response = await creating;
      expect(response.ok(), await response.text()).toBe(true);
      const thread = threadSchema.parse((await response.json()).data);
      const drawing = thread.messages[0]?.attachments?.find(image => image.id === thread.drawingAttachmentId);
      if (!drawing) throw new Error('Missing saved drawing attachment');
      await expect.poll(() => receipts(fx, owner.headers, fx.a.workingCopyId, thread.id), { timeout: 20_000 }).toMatchObject([
        { dispatch: { delivery: { status: 'accepted' }, evidence: { items: [{ id: drawing.id, mode: 'local-path' }] } } },
      ]);
      const sends = provider === 'Orca' ? await orca.sends() : await t3.sends();
      const markdown = sends[0]?.body ?? '';
      const file = /`([^`\r\n]+\.png)`/u.exec(markdown)?.[1];
      expect(markdown).toContain(body);
      if (!file?.startsWith(local + path.sep)) throw new Error('Missing local drawing file');
      expect(createHash('sha256').update(await readFile(file)).digest('hex')).toBe(drawing.sha256);
      const screenshot = sharp(file);
      expect((await screenshot.metadata()).format).toBe('png');
      expect((await screenshot.stats()).channels.some(channel => channel.stdev > 4)).toBe(true);
      const otherSession = await fx.session('client');
      expect(await receipts(fx, otherSession.headers, fx.a.workingCopyId, thread.id)).toEqual([]);
      expect(JSON.stringify(await receipts(fx, owner.headers, fx.a.workingCopyId, thread.id))).not.toContain(local);
    }
    await openIdeStatus(page, ['Orca · Local review chat', 'T3 Code · Design review'], 'T3 Code · Design review');
    await t3.configure({ noThreads: true });
    await expect(picker.getByRole('radio', { name: /^T3 Code · / })).toHaveCount(0, { timeout: 30_000 });
    await expect(picker.getByRole('radio', { name: 'Orca · Local review chat', checked: false })).toBeVisible({ timeout: 30_000 });
    await expect(picker.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(picker.getByText('Choose a live agent to send comments')).toBeVisible();
    await expect(picker.getByRole('radio', { name: 'Orca · Local review chat', checked: true })).toHaveCount(0);
    await captureReview(page, info, 'ide-external-canvas-fallback.png');
    await picker.getByRole('radio', { name: 'Orca · Local review chat', exact: true }).click();
    await expect(picker.getByRole('radio', { name: 'Orca · Local review chat', checked: true })).toBeVisible();
    await page.keyboard.press('Escape');
    const fallback = await openComment(page);
    await expect(fallback.locator('.agent-delivery-picker > button')).toHaveAttribute('data-tooltip', 'Orca · Local review chat');
    await saveComment(page, fallback, 'Send after choosing Orca when T3 Code disappears', 'send');
    await expect.poll(async () => (await orca.sends()).at(-1)?.body).toContain('Send after choosing Orca when T3 Code disappears');

    await worker.close();
    await expect(dot).toHaveAccessibleName('No IDE connected');
    await openIdeStatus(page, []);
    await captureReview(page, info, 'ide-external-canvas-empty.png');
  } finally {
    await worker.close();
    await Promise.all([context.close(), otherContext.close()]);
  }
});

test('rejects agent attribution on external HTTP and preserves MCP attribution', async () => {
  const { headers } = await fx.session('designer');
  const { workingCopyId, projectId } = fx.a;
  const artboardId = desktopBoard;
  const { renderId, contentRevision, viewport, theme, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
  const create = { workingCopyId, body: 'External attribution control',
    target: { kind: 'region', projectId, artboardId, rect: { x: 20, y: 20, width: 80, height: 60 } },
    observed: { renderId, contentRevision, viewport, theme, scenario, scroll: { x: 0, y: 0 } },
  };
  async function rejected(route: string, input: object) {
    const response = await fx.raw(route, headers, 'POST', { ...input, authorType: 'agent' });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'invalid_input' } });
  }
  const comments = '/api/working-copies/' + workingCopyId + '/comments';
  await rejected('/api/operations/design_create_comment', create);
  await rejected(comments, create);
  const thread = await fx.success('design_create_comment', { ...create, authorType: 'human' }, headers);
  expect(thread.messages[0]?.author).toBe('human');
  const reply = { workingCopyId, threadId: thread.id, expectedThreadVersion: 1, body: 'Attribution reply' };
  await rejected('/api/operations/design_reply_comment', reply);
  await rejected(comments + '/' + thread.id + '/replies', reply);
  const human = await fx.success('design_reply_comment', { ...reply, authorType: 'human' }, headers);
  expect(human.messages.at(-1)?.author).toBe('human');
  const mcp = await externalMcp(fx, 'designer');
  try {
    const agent = await mcp.call('design_reply_comment', { ...reply, expectedThreadVersion: 2, authorType: 'agent', authorName: 'Fixture agent' });
    expect(agent.ok, JSON.stringify(agent.error)).toBe(true);
    expect(threadSchema.parse(agent.data).messages.at(-1)).toMatchObject({ author: 'agent', authorName: 'Fixture agent' });
  } finally { mcp.revoke(); }
});
