import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { unverifiedUpdateSlot, updateApplyPath, updateStatusPath } from '../../src/contracts/application-update.js';
import { DesignError } from '../../src/contracts/design-error.js';
import { createDemoProject } from '../../src/project/demo.js';
import { createApplicationUpdates } from '../../src/service/application-update.js';
import { createService } from '../../src/service/index.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import { createComment } from './comments.js';
import { expect, test } from './fixture.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const current = '1.9.0';
const release = '1.10.0';
const newer = '1.10.1';
const landing = 'artboard-landing-desktop';
const frame = (page: Page) => page.locator(`article[data-artboard-id="${landing}"]`);
const toast = (page: Page) => page.getByTestId('update-toast');
const pill = (page: Page) => page.getByTestId('update-pill');

function observeErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  return errors;
}

async function preferences(page: Page, theme: 'dark' | 'light', language: 'ru' | 'en') {
  await page.addInitScript(({ theme, language }) => {
    if (window !== window.top) return;
    localStorage.setItem('helpra-design-ui-theme', theme);
    localStorage.setItem('helpra.ui.language', language);
  }, { theme, language });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
}

async function expectUpdatePopoverMotion(trigger: Locator, exiting = false) {
  const [proof] = await Promise.all([
    trigger.page().evaluate(async () => {
      const deadline = performance.now() + 1500;
      do {
        const popup = document.querySelector('.update-popover[role="region"]');
        const transitions = popup?.getAnimations().filter(item => item instanceof CSSTransition) ?? [];
        const opacity = transitions.find(item => item.transitionProperty === 'opacity');
        const duration = opacity?.effect?.getTiming().duration;
        if (popup && typeof duration === 'number' && transitions.some(item => item.transitionProperty === 'scale')) {
          const easing = getComputedStyle(popup).transitionTimingFunction.split('),')[0] + ')';
          for (const animation of transitions) animation.pause();
          await Promise.all(transitions.map(animation => animation.ready));
          const sample = (time: number) => {
            for (const animation of transitions) animation.currentTime = time;
            const { opacity, scale, translate, transform } = getComputedStyle(popup);
            return { opacity: Number(opacity), scale: scale === 'none' ? 1 : Number(scale), translate, transform };
          };
          const frames = [sample(0), sample(duration / 2), sample(duration)];
          for (const animation of transitions) animation.finish();
          return { frames, duration, easing, inert: popup.hasAttribute('inert') };
        }
        await new Promise(requestAnimationFrame);
      } while (performance.now() < deadline);
      throw new Error('Missing update popover transition');
    }),
    exiting ? trigger.page().keyboard.press('Escape') : trigger.click(),
  ]);
  expect(proof.duration).toBe(exiting ? 80 : 110);
  expect(proof.easing).toBe(exiting ? 'cubic-bezier(0.4, 0, 1, 1)' : 'cubic-bezier(0.22, 1, 0.36, 1)');
  const [first, middle, last] = proof.frames;
  const shown = { opacity: 1, scale: 1, translate: 'none', transform: 'none' };
  const hidden = { opacity: 0, scale: exiting ? 0.98 : 0.975, translate: 'none', transform: 'none' };
  expect(first).toEqual(exiting ? shown : hidden);
  expect(last).toEqual(exiting ? hidden : shown);
  expect(middle?.opacity).toBeGreaterThan(0);
  expect(middle?.opacity).toBeLessThan(1);
  expect(middle?.scale).toBeGreaterThan(hidden.scale);
  expect(middle?.scale).toBeLessThan(1);
  expect(proof.inert).toBe(exiting);
  expect(proof.frames.every(frame => frame.translate === 'none' && frame.transform === 'none')).toBe(true);
}

async function expectBottomRight(page: Page) {
  const update = page.locator('[data-update-layer]:visible');
  const bounds = await update.boundingBox();
  const inset = await toast(page).isVisible() ? 16 : 20;
  const viewport = page.viewportSize();
  if (!bounds || !viewport) throw new Error('Update surface has no viewport geometry');
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(viewport.width - bounds.x - bounds.width).toBeCloseTo(inset, 0);
  expect(viewport.height - bounds.y - bounds.height).toBeCloseTo(inset, 0);
  return bounds;
}

async function expectClearOfCanvasControls(page: Page) {
  const bounds = await expectBottomRight(page);
  for (const selector of ['.zoom-control', '.editor-toolbar']) {
    const control = await page.locator(selector).boundingBox();
    if (!control) throw new Error('Canvas control is missing');
    expect(bounds.x >= control.x + control.width || bounds.x + bounds.width <= control.x ||
      bounds.y >= control.y + control.height || bounds.y + bounds.height <= control.y,
    `Update surface ${JSON.stringify(bounds)} overlaps ${selector} ${JSON.stringify(control)}`).toBe(true);
  }
}

for (const [theme, language] of [['dark', 'ru'], ['light', 'en']] as const) {
  test(`remembers each release and collapses without covering the canvas in ${theme}, ${language}`, async ({ design, page }, info) => {
    const errors = observeErrors(page);
    let available = release;
    await preferences(page, theme, language);
    await page.clock.install();
    await page.setViewportSize({ width: 640, height: 650 });
    await page.route(`**${updateStatusPath}`, route => route.fulfill({ json: {
      ok: true, data: { mode: 'self_update', currentVersion: current, availableVersion: available, phase: 'idle' },
    } }));
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landing}`);
    await expect(frame(page).frameLocator('iframe').locator('[data-design-id="hero-title"]')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(toast(page)).toContainText(language === 'ru' ? 'Доступна новая версия' : 'New version available');
    await expect(toast(page)).toContainText(`v${release}`);
    await expectCompactPopup(toast(page), theme);
    await expectClearOfCanvasControls(page);
    await page.screenshot({ path: info.outputPath(`${theme}-toast.png`) });
    if (language === 'ru') {
      await toast(page).getByRole('button', { name: 'Позже' }).click();
    } else {
      await toast(page).hover();
      await page.clock.runFor(10_000);
      await expect(toast(page)).toBeVisible();
      await page.mouse.move(15, 150);
      await page.clock.runFor(9001);
    }

    const label = language === 'ru' ? 'Доступно обновление' : 'Update available';
    await expect(pill(page).getByRole('button', { name: label, exact: true })).toBeVisible();
    await expect(toast(page)).toBeHidden();
    await expectCompactPopup(pill(page), theme, 'fab');
    await expectClearOfCanvasControls(page);
    await page.screenshot({ path: info.outputPath(`${theme}-pill.png`) });
    await frame(page).locator('.artboard-label').click({ button: 'right' });
    await page.getByRole('menuitem', { name: language === 'ru' ? /^Копировать макет / : /^Copy artboard / }).click();
    const feedback = page.locator('.global-notice');
    const pillBounds = await expectBottomRight(page);
    await expectCompactPopup(feedback, theme, 'lift');
    const feedbackBounds = await feedback.boundingBox();
    expect(feedbackBounds && feedbackBounds.y + feedbackBounds.height <= pillBounds.y - 8).toBe(true);
    await feedback.getByRole('button', { name: language === 'ru' ? 'Скрыть сообщение' : 'Dismiss message' }).click();
    await page.reload();
    await expect(toast(page)).toHaveCount(0);
    const trigger = pill(page).getByRole('button', { name: label, exact: true });
    await trigger.focus();
    await page.clock.runFor(400);
    await expect(page.getByRole('tooltip')).toHaveText(`v${release}`);
    await pill(page).getByRole('button', { name: language === 'ru' ? /Скрыть обновление/ : /Dismiss until/ }).click();
    await expect(pill(page)).toHaveCount(0);

    const checked = page.waitForResponse(`**${updateStatusPath}`);
    await page.reload();
    await checked;
    await expect(pill(page)).toHaveCount(0);
    await expect(toast(page)).toHaveCount(0);
    available = newer;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(toast(page)).toContainText(`v${newer}`);
    await toast(page).getByRole('button', { name: language === 'ru' ? 'Свернуть уведомление' : 'Collapse update notice' }).click();
    await expect(pill(page)).toContainText(label);
    expect(errors).toEqual([]);
  });
}

test('defers for a real comment draft, recovers from failure, and reloads the same canvas camera after a service restart', async ({ page }) => {
  const errors = observeErrors(page);
  const root = await mkdtemp(path.join(tmpdir(), 'helpra-update-browser-'));
  const projectRoot = path.join(root, 'project');
  const stateDir = path.join(root, 'state');
  let service: Awaited<ReturnType<typeof createService>> | undefined;
  let activeUpdate: Promise<void> | undefined;
  let attempts = 0;
  let admissions = 0;
  let allowRestart = () => {};
  const restartGate = new Promise<void>(resolve => { allowRestart = resolve; });

  function start(currentVersion: string, controlPort = 0, previewPort = 0) {
    return createService({ stateDir, controlPort, previewPort, updates: createApplicationUpdates({
      mode: 'self_update', currentVersion, latest: async () => release,
      prepareUpdate: async version => {
        admissions += 1;
        if (admissions === 1) throw new DesignError('update_conflict', 'Fixture slot conflict', { reason: unverifiedUpdateSlot });
        if (admissions === 2) throw new DesignError('update_conflict', 'Another update is in progress.');
        return () => activeUpdate = (async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('Fixture download failed');
          await restartGate;
          const old = service;
          if (!old) throw new Error('Fixture has no active service');
          await old.close();
          service = await start(version, Number(new URL(old.controlOrigin).port), Number(new URL(old.previewOrigin).port));
        })();
      },
    }) });
  }

  try {
    await createDemoProject(projectRoot);
    service = await start(current);
    const { workingCopyId } = await service.workspace.openProject({ rootPath: projectRoot });
    await preferences(page, 'light', 'en');
    await page.goto(`${service.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${landing}`);
    await toast(page).getByRole('button', { name: 'Later' }).click();
    await page.getByRole('button', { name: 'Leave comment', exact: true }).click();
    const hero = frame(page).frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });
    await pickCommentTarget(page, hero);
    const draft = page.getByRole('textbox', { name: 'Comment text', exact: true });
    await draft.fill('Still editing this comment');
    await pill(page).getByRole('button', { name: 'Update available', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Finish editing' })).toBeVisible();
    await expect(draft).toHaveValue('Still editing this comment');
    expect(admissions).toBe(0);
    expect(attempts).toBe(0);
    await draft.press('Escape');
    await expect(draft).toHaveCount(0);

    const retry = pill(page).getByRole('button', { name: 'Update available', exact: true });
    const help = page.getByRole('status').filter({ hasText: "application-updates in this instance's state directory" });
    const unverified = page.waitForResponse(`**${updateApplyPath}`);
    await retry.click();
    expect((await unverified).status()).toBe(409);
    await expect(help).toContainText('Restart the service and try again.');
    await expect(retry).toBeEnabled();
    expect(attempts).toBe(0);

    const busy = page.waitForResponse(`**${updateApplyPath}`);
    await retry.click();
    expect((await busy).status()).toBe(409);
    await expect(page.getByRole('status').filter({ hasText: 'Could not update Helpra Design.' })).toBeVisible();
    await expect(help).toHaveCount(0);
    await expect(retry).toBeEnabled();

    await retry.click();
    await expect(page.getByRole('dialog', { name: 'Updating…' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Could not update Helpra Design.' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Updating…' })).toBeHidden();
    expect(attempts).toBe(1);

    await page.locator('.zoom-readout button').click();
    await page.locator('.zoom-presets').getByRole('button', { name: '75%' }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.zoom-readout')).toHaveText('75%');
    const beforeBounds = await frame(page).boundingBox();
    if (!beforeBounds) throw new Error('Fixture artboard is missing');
    const beforeUrl = page.url();
    const apply = page.waitForResponse(`**${updateApplyPath}`);
    await pill(page).getByRole('button', { name: 'Update available', exact: true }).click();
    expect((await apply).status()).toBe(202);
    await expect(page.getByRole('dialog', { name: 'Updating…' })).toBeVisible();
    await page.keyboard.press('Enter');
    expect(attempts).toBe(2);
    const reloaded = page.waitForEvent('domcontentloaded');
    allowRestart();
    await reloaded;
    await expect(page).toHaveURL(beforeUrl);
    await expect(frame(page)).toHaveAttribute('data-page-id', 'page-landing');
    await expect(page.locator('.zoom-readout')).toHaveText('75%');
    await expect.poll(async () => (await frame(page).boundingBox())?.x).toBeCloseTo(beforeBounds.x, 0);
    await expect.poll(async () => (await frame(page).boundingBox())?.y).toBeCloseTo(beforeBounds.y, 0);
    await expect(pill(page)).toHaveCount(0);
    const expectedConflict = 'Failed to load resource: the server responded with a status of 409 (Conflict)';
    expect(errors.filter(error => error !== expectedConflict)).toEqual([]);
  } finally {
    allowRestart();
    await activeUpdate?.catch(() => undefined);
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('keeps an unsent attachment-only reply when the update pill is clicked', async ({ design, page }) => {
  const thread = await createComment(design);
  const errors = observeErrors(page);
  let applies = 0;
  await preferences(page, 'light', 'en');
  await page.route(`**${updateStatusPath}`, route => route.fulfill({ json: {
    ok: true, data: { mode: 'self_update', currentVersion: current, availableVersion: release, phase: 'idle' },
  } }));
  await page.route(`**${updateApplyPath}`, async route => {
    applies += 1;
    await route.fulfill({ json: { ok: true, data: { phase: 'updating' } }, status: 202 });
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landing}&threadId=${thread.id}`);
  await toast(page).getByRole('button', { name: 'Later' }).click();

  const reply = page.locator('.canvas-thread-popup');
  const attachment = 'review-reference.png';
  await reply.locator('input[type=file]').setInputFiles({ name: attachment, mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64') });
  const draft = reply.getByTestId('review-attachment-drafts').getByAltText(attachment);
  await expect(draft).toBeVisible();
  await expect(reply.getByRole('textbox')).toHaveValue('');
  const save = reply.getByRole('button', { name: 'Save', exact: true });
  await save.focus();
  await pill(page).getByRole('button', { name: 'Update available', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Finish editing' })).toBeVisible();
  await expect(draft).toBeVisible();
  expect(applies).toBe(0);

  await save.click();
  await expect(draft).toHaveCount(0);
  await expect(reply.getByAltText(attachment)).toBeVisible();
  expect(errors).toEqual([]);
});

for (const [theme, language] of [['light', 'ru'], ['light', 'en'], ['dark', 'ru'], ['dark', 'en']] as const) {
  test(`Kubernetes shows read-only version information to Admin in ${theme}, ${language}`, async () => {
    const fixture = await externalEditorFixture({ tls: true, updates: createApplicationUpdates({
      mode: 'kubernetes', currentVersion: current, latest: async () => release,
    }) });
    try {
      const browser = await fixture.launchBrowser();
      try {
        const locale = language === 'ru' ? 'ru-RU' : 'en-US';
        const member = await browser.newPage({ locale });
        const memberErrors = observeErrors(member);
        let memberChecks = 0;
        member.on('request', request => { if (new URL(request.url()).pathname === updateStatusPath) memberChecks += 1; });
        await preferences(member, theme, language);
        await signIn(member, fixture.controlOrigin, fixtureEmail('designer'), admin.password, language);
        await expect(member.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(member.locator('[data-update-layer]')).toHaveCount(0);
        expect(memberChecks).toBe(0);
        expect(memberErrors).toEqual([]);

        const administrator = await browser.newPage({ locale });
        const errors = observeErrors(administrator);
        await preferences(administrator, theme, language);
        await administrator.addInitScript(() => {
          if (window !== window.top) return;
          localStorage.setItem('helpra-design:github-star-prompt:test', 'true');
          localStorage.setItem('helpra-design:github-star-prompt:v1', JSON.stringify({ hasValueAction: true }));
        });
        await signIn(administrator, fixture.controlOrigin, admin.email, admin.password, language);
        const title = language === 'ru' ? 'Доступна новая версия' : 'New version available';
        await expect(toast(administrator)).toHaveAccessibleName(title);
        await expect(toast(administrator).getByRole('status')).toHaveText(`${title} v${release}`);
        const message = language === 'ru' ? 'Обратитесь к системному администратору для обновления' : 'Contact your system administrator to update';
        await expect(toast(administrator)).toContainText(message);
        await expect(toast(administrator).getByRole('button', { name: language === 'ru' ? 'Обновить' : 'Update', exact: true })).toHaveCount(0);
        const notification = await expectBottomRight(administrator);
        const starPrompt = administrator.locator('.github-star-prompt');
        await expect(starPrompt).toBeVisible();
        await expect.poll(async () => {
          const bounds = await starPrompt.boundingBox();
          return bounds && bounds.y + bounds.height <= notification.y - 8;
        }).toBe(true);
        await toast(administrator).getByRole('button', { name: language === 'ru' ? 'Позже' : 'Later' }).click();
        await administrator.goto(fixture.controlOrigin + '/settings');
        const label = language === 'ru' ? 'Доступно обновление' : 'Update available';
        const trigger = pill(administrator).getByRole('button', { name: label, exact: true });
        await administrator.emulateMedia({ reducedMotion: 'no-preference' });
        await expectUpdatePopoverMotion(trigger);
        const details = administrator.getByRole('region', { name: label });
        await expect(details).toContainText(message);
        await expect(details).toContainText(`v${current}`);
        await expect(details).toContainText(`v${release}`);
        await expectCompactPopup(details, theme);
        await expectBottomRight(administrator);
        await expectUpdatePopoverMotion(trigger, true);
        await expect(details).toBeHidden();
        await administrator.emulateMedia({ reducedMotion: 'reduce' });
        await trigger.click();
        await expect(details).toHaveCSS('animation-name', 'none');
        await expect(details).toHaveCSS('opacity', '1');
        await expect(details).toHaveCSS('scale', 'none');
        await administrator.keyboard.press('Escape');
        await expect(details).toBeHidden();
        await administrator.emulateMedia({ reducedMotion: 'no-preference' });
        await expectUpdatePopoverMotion(trigger);
        await expectUpdatePopoverMotion(trigger, true);

        expect(errors).toEqual([]);

        const { cookies } = await administrator.context().storageState();
        const compact = await browser.newPage({ locale, viewport: { width: 667, height: 220 }, storageState: { cookies, origins: [] } });
        const compactErrors = observeErrors(compact);
        await preferences(compact, theme, language);
        await compact.goto(`${fixture.controlOrigin}/?workingCopyId=${fixture.a.workingCopyId}&artboardId=${landing}`);
        await expect(frame(compact).frameLocator('iframe').locator('[data-design-id="hero-title"]')).toBeVisible();
        await expect(toast(compact)).toContainText(message);
        await compact.screenshot({ path: test.info().outputPath(`${language}-admin-toast-667x220.png`) });
        await expectClearOfCanvasControls(compact);
        const [tools, zoom] = await Promise.all([
          compact.locator('.editor-toolbar').boundingBox(), compact.locator('.zoom-control').boundingBox(),
        ]);
        if (!tools || !zoom) throw new Error('The toolbar and zoom controls must have geometry');
        expect(tools.y).toBeGreaterThanOrEqual(zoom.y + zoom.height);
        await toast(compact).getByRole('button', { name: language === 'ru' ? 'Позже' : 'Later' }).click();
        await pill(compact).getByRole('button', { name: label, exact: true }).click();
        const compactDetails = compact.getByRole('region', { name: label });
        await expect(compactDetails).toBeVisible();
        await expectClearOfCanvasControls(compact);
        await expect(compactDetails).toHaveCSS('overflow-y', 'auto');
        expect(await compactDetails.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
        expect(compactErrors).toEqual([]);
      } finally { await browser.close(); }
    } finally { await fixture.close(); }
  });
}

test('suppresses the update check and notification when the native host bridge is active', async ({ design, page }) => {
  const errors = observeErrors(page);
  let checks = 0;
  await page.route(`**${updateStatusPath}`, route => { checks += 1; return route.continue(); });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'helpraDesignHost', { value: {
      getContext: async () => ({
        host: 'desktop', authMode: 'trusted-local', theme: 'light', locale: 'en', activeAgent: null, availableAgents: [],
        capabilities: { sendToAgent: true, nativeContextMenu: false, revealInFolder: false, fullscreenToggle: false },
      }),
      onContextChanged: () => () => undefined,
      sendToAgent: async () => ({ ok: true }),
    } });
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landing}`);
  await expect(frame(page)).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('[data-update-layer]')).toHaveCount(0);
  expect(checks).toBe(0);
  expect(errors).toEqual([]);
});
