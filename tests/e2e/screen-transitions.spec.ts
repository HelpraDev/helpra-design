import { expectPopupExit, expectReducedPopup, pauseNextPopupEntrance } from '../fixtures/popup-exit-motion.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, type DesignScenario } from './fixture.js';

const landingDesktopId = 'artboard-landing-desktop';
const landingMobileId = 'artboard-landing-mobile';
const appDesktopId = 'artboard-app-desktop';
const adminDesktopId = 'artboard-admin-desktop';
const captureDir = process.env.HELPRA_TRANSITIONS_CAPTURE_DIR;

async function openArtboard(page: Page, design: DesignScenario, artboardId = landingDesktopId) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  await expect(frame).toHaveClass(/\bactive\b/, { timeout: 30_000 });
  await expect(frame.locator('iframe')).toHaveCount(1, { timeout: 30_000 });
  await expect(frame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });
  return frame;
}

async function previewCenter(iframe: Locator, target: Locator) {
  const point = await target.evaluate(element => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return { x: (left + width / 2) / innerWidth, y: (top + height / 2) / innerHeight };
  });
  const bounds = await iframe.boundingBox();
  if (!bounds) throw new Error('Missing preview bounds');
  // Pointer input uses editor coordinates, including the canvas zoom applied to the iframe.
  return { x: bounds.x + point.x * bounds.width, y: bounds.y + point.y * bounds.height };
}

async function waitForCameraToSettle(page: Page) {
  await page.locator('.canvas-space').evaluate(element => new Promise<void>(resolve => {
    let previous = '';
    let stableFrames = 0;
    const sample = () => {
      const transform = getComputedStyle(element).transform;
      stableFrames = transform === previous ? stableFrames + 1 : 0;
      previous = transform;
      if (stableFrames >= 3) resolve();
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }));
}

async function postTransitions(design: DesignScenario, body: Record<string, unknown>) {
  const response = await fetch(
    `${design.controlOrigin}/api/working-copies/${design.workingCopyId}/transitions`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${design.agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  expect(response.status).toBe(200);
  return response.json();
}

test('transition hint disappears on leaving the button or jumping directly to the canvas', async ({ design, page }) => {
  await postTransitions(design, {
    transitions: [{ artboardId: landingDesktopId, nodeId: 'hero-primary-control', targetArtboardId: appDesktopId }],
  });
  const frame = await openArtboard(page, design);
  const iframe = frame.locator('iframe');
  const preview = frame.frameLocator('iframe');
  const start = preview.getByRole('button', { name: 'Start your workspace', exact: true });
  const tooltip = preview.locator('[data-helpra-transition-tooltip]');

  await start.hover();
  await expect(tooltip).toHaveText('→ app desktop');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveCSS('pointer-events', 'none');
  await expectCompactPopup(tooltip, await tooltip.getAttribute('data-theme') === 'light' ? 'light' : 'dark', 'lift');
  const hint = await previewCenter(iframe, tooltip);
  await page.mouse.move(hint.x, hint.y);
  await expect(preview.locator('[data-helpra-transition-tooltip]:popover-open')).toHaveCount(0);
  await expect(tooltip).toBeHidden();

  await start.hover();
  await expect(tooltip).toBeVisible();
  const canvas = await page.locator('.workspace').evaluate(element => {
    const { left, top, width, height } = element.getBoundingClientRect();
    for (const x of [left + 8, left + width - 8]) {
      for (const y of [top + 8, top + height - 8]) {
        if (document.elementFromPoint(x, y) === element) return { x, y };
      }
    }
    throw new Error('No blank canvas point outside the artboards');
  });
  await page.mouse.move(canvas.x, canvas.y, { steps: 1 });
  await expect(tooltip).toBeHidden();

  await page.locator('.workspace').focus();
  await start.hover();
  await expect(tooltip).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tooltip).toBeHidden();

  await page.mouse.move(canvas.x, canvas.y);
  await start.hover();
  await expect(tooltip).toBeVisible();
  await page.mouse.move(-1, -1);
  await expect(tooltip).toBeHidden();
});

test('transition hint clears on canvas wheel, zoom, right drag, blur and mode changes', async ({ design, page }) => {
  await postTransitions(design, {
    transitions: [{ artboardId: landingDesktopId, nodeId: 'hero-primary-control', targetArtboardId: appDesktopId }],
  });
  const frame = await openArtboard(page, design);
  const iframe = frame.locator('iframe');
  const preview = frame.frameLocator('iframe');
  const start = preview.getByRole('button', { name: 'Start your workspace', exact: true });
  const tooltip = preview.locator('[data-helpra-transition-tooltip]');
  const canvas = page.locator('.canvas-space');
  const showHint = async () => {
    await waitForCameraToSettle(page);
    await page.mouse.move(15, 20);
    const point = await previewCenter(iframe, start);
    await page.mouse.move(point.x, point.y, { steps: 8 });
    await expect(tooltip).toBeVisible();
    return point;
  };

  await showHint();
  const originalTransform = await canvas.getAttribute('style');
  await page.mouse.wheel(0, 70);
  await expect(tooltip).toBeHidden();
  await expect(canvas).not.toHaveAttribute('style', originalTransform ?? '');

  await showHint();
  const pannedTransform = await canvas.getAttribute('style');
  await page.keyboard.down('Control');
  try { await page.mouse.wheel(0, -80); }
  finally { await page.keyboard.up('Control'); }
  await expect(tooltip).toBeHidden();
  await expect(canvas).not.toHaveAttribute('style', pannedTransform ?? '');

  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'Уместить макет', exact: true }).click();
  const point = await showHint();
  const zoomedTransform = await canvas.getAttribute('style');
  await page.mouse.down({ button: 'right' });
  try {
    await expect(tooltip).toBeHidden();
    await page.mouse.move(point.x + 25, point.y + 10);
  } finally { await page.mouse.up({ button: 'right' }); }
  await expect(tooltip).toBeHidden();
  await expect(canvas).not.toHaveAttribute('style', zoomedTransform ?? '');

  const play = page.getByRole('button', { name: 'Просмотр', exact: true });
  await play.focus();
  await showHint();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(tooltip).toBeHidden();
  await showHint();
  await page.keyboard.press('Enter');
  await expect(play).toHaveAttribute('aria-pressed', 'true');
  await expect(tooltip).toBeHidden();
});

test('canvas click transitions across canvases with hover tooltip, smooth flyTo, back pill, Alt+Left, and Alt+Click inspect', async ({
  design,
  page,
}) => {
  await postTransitions(design, {
    transitions: [
      {
        artboardId: landingDesktopId,
        nodeId: 'hero-primary-control',
        targetArtboardId: appDesktopId,
        label: 'Перейти в приложение',
      },
      {
        artboardId: appDesktopId,
        nodeId: 'settings-control',
        targetArtboardId: adminDesktopId,
      },
    ],
  });

  const landingFrame = await openArtboard(page, design, landingDesktopId);
  const startBtn = landingFrame.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });

  // Hovering a linked element shows cursor: pointer and the compact target tooltip
  await startBtn.hover();
  await expect(startBtn).toHaveCSS('cursor', 'pointer');
  const tooltip = landingFrame.frameLocator('iframe').locator('[data-helpra-transition-tooltip="true"]');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('app desktop');

  // Alt+Click selects the element in Inspector without navigating
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Контекстная панель' });
  await startBtn.click({ modifiers: ['Alt'] });
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingDesktopId);
  await expect(panel.getByTestId('element-transition-section')).toContainText('app desktop');
  await page.getByRole('button', { name: 'Закрыть панель', exact: true }).click();

  // Direct click on canvas switches canvas/page and flies camera to appDesktopId
  await startBtn.click();
  const appFrame = page.locator(`article[data-artboard-id="${appDesktopId}"]`);
  await expect(appFrame).toHaveClass(/\bactive\b/);
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-app');
  await expect(appFrame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });

  const backPill = page.getByTestId('transition-back-pill');
  await expect(backPill).toBeVisible();
  await expect(backPill).toContainText('landing desktop');

  // Second hop: app desktop -> admin desktop
  await waitForCameraToSettle(page);
  const appPreview = appFrame.frameLocator('iframe');
  const settingsBtn = appPreview.getByRole('button', { name: 'Settings', exact: true });
  await expect(settingsBtn).toHaveCSS('cursor', 'pointer');
  const settings = await previewCenter(appFrame.locator('iframe'), settingsBtn);
  await page.mouse.move(15, 20);
  await page.mouse.move(settings.x, settings.y, { steps: 8 });
  await expect(appPreview.locator('[data-helpra-transition-tooltip]:popover-open')).toHaveText('→ admin desktop');
  await page.mouse.click(settings.x, settings.y);
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', adminDesktopId);
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-admin');
  await expect(backPill).toContainText('app desktop');
  await expect(backPill.locator('.transition-back-depth')).toHaveText('2');

  // Alt+ArrowLeft steps back to app desktop
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', appDesktopId);
  await expect(backPill).toContainText('landing desktop');

  // Clicking back pill returns to landing desktop and hides the pill
  await backPill.getByRole('button', { name: /Назад: landing desktop/ }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingDesktopId);
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-landing');
  await expect(backPill).toHaveCount(0);
});

test('supports declarative HTML transition attributes (data-design-link, data-navigate-to, href=#artboard:...)', async ({
  design,
  page,
}) => {
  const currentRes = await fetch(`${design.controlOrigin}/api/operations/design_get_context`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${design.agentToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workingCopyId: design.workingCopyId, detail: 'files', paths: ['src/landing.html'] }),
  });
  const currentJson = (await currentRes.json()) as {
    ok: true;
    data: { contentRevision: string; files: { path: string; content: string; hash: string }[] };
  };
  const file = currentJson.data.files[0];
  if (!file) throw new Error('Expected src/landing.html');

  const updatedHtml = file.content.replace(
    '<nav>Product &nbsp; Workspace &nbsp; Resources</nav>',
    `<nav><button type="button" data-design-link="${appDesktopId}">Open App Link</button> <button type="button" data-navigate-to="${adminDesktopId}">Open Admin Nav</button> <a href="#artboard:${landingMobileId}">Open Mobile Hash</a></nav>`,
  );

  const applyRes = await fetch(`${design.controlOrigin}/api/operations/design_apply_changes`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${design.agentToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workingCopyId: design.workingCopyId,
      operationId: 'add-declarative-links',
      expectedRevision: currentJson.data.contentRevision,
      changeScope: { kind: 'project' },
      changes: [{ path: 'src/landing.html', expectedHash: file.hash, content: updatedHtml }],
    }),
  });
  expect(applyRes.status).toBe(200);

  const frame = await openArtboard(page, design, landingDesktopId);
  const iframe = frame.locator('iframe');
  const preview = iframe.contentFrame();
  const backPill = page.getByTestId('transition-back-pill');
  const clickLink = async (link: Locator) => {
    await waitForCameraToSettle(page);
    const point = await previewCenter(iframe, link);
    await page.mouse.move(15, 20);
    await page.mouse.move(point.x, point.y, { steps: 8 });
    await page.mouse.click(point.x, point.y);
  };

  // 1. data-design-link
  await clickLink(preview.getByRole('button', { name: 'Open App Link', exact: true }));
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', appDesktopId);
  await backPill.getByRole('button', { name: /Назад: landing desktop/ }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingDesktopId);

  // 2. data-navigate-to
  await clickLink(preview.getByRole('button', { name: 'Open Admin Nav', exact: true }));
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', adminDesktopId);
  await backPill.getByRole('button', { name: /Назад: landing desktop/ }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingDesktopId);

  // 3. href="#artboard:..."
  await clickLink(preview.getByRole('link', { name: 'Open Mobile Hash', exact: true }));
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingMobileId);
});

test('Play mode switches instantly on transition click and flashes clickable hotspots on empty area click', async ({
  design,
  page,
}) => {
  await postTransitions(design, {
    transitions: [
      {
        artboardId: landingDesktopId,
        nodeId: 'hero-primary-control',
        targetArtboardId: appDesktopId,
      },
    ],
  });

  const frame = await openArtboard(page, design, landingDesktopId);
  await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Просмотр', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Clicking non-interactive area in Play mode flashes transition hotspots
  await frame.frameLocator('iframe').locator('[data-design-id="hero-title"]').click();
  const hotspot = frame.frameLocator('iframe').locator('[data-helpra-transition-hotspot="true"]');
  await expect(hotspot).toHaveCount(1);
  await expect(hotspot).toBeVisible();
  await expect(hotspot).toHaveCount(0, { timeout: 2500 });

  // Normal non-transition button still executes its prototype JS behavior
  await frame.frameLocator('iframe').getByRole('button', { name: 'Explore the product', exact: true }).click();
  await expect(frame.frameLocator('iframe').locator('#notice')).toHaveText('Your workspace is ready to begin.');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingDesktopId);

  // Clicking the linked button switches immediately to target artboard across canvases
  await frame.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', appDesktopId);
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-app');
  await expect(page.getByTestId('transition-back-pill')).toContainText('landing desktop');
});

test('UI Inspector transition picker saves fast without reloading iframes, works on click, and renders cleanly in Dark and Light themes', async ({
  design,
  page,
}) => {
  const frame = await openArtboard(page, design, landingDesktopId);
  const initialSrc = await frame.locator('iframe').getAttribute('src');

  const calls: string[] = [];
  page.on('request', (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/operations/')) calls.push(pathname.slice('/api/operations/'.length));
  });

  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Контекстная панель' });
  const startBtn = frame.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await startBtn.click();
  await expect(panel.locator('.selection-title')).toContainText('button');
  const properties = panel.getByTestId('element-properties');
  await expect(properties).toContainText('Start your workspace');
  await expect(properties).toContainText('Положение');
  await expect(properties).toContainText('Размер');
  await expect(properties).toContainText('Типографика');
  await expect(properties.locator('.minimal-fill-swatch')).toHaveCount(2);
  await expect(panel.getByTestId('inspector-radius-section')).toHaveCount(0);

  // Open picker popover and verify 1:1 portal mounted on document.body
  await panel.getByRole('button', { name: 'Переход → Выбрать экран', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Выбор целевого экрана' });
  await expect(picker).toBeVisible();
  expect(await picker.evaluate((el) => el.parentElement === document.body)).toBe(true);

  // Search and pick app desktop
  await picker.getByRole('searchbox', { name: 'Поиск экрана' }).fill('app desktop');
  const option = picker.locator(`[data-target-artboard-id="${appDesktopId}"]`);
  await expect(option).toBeVisible();

  // Measure only network activity triggered by saving the transition
  calls.length = 0;
  const savedResponse = page.waitForResponse(
    (res) => res.url().endsWith('/design_set_screen_transitions') && res.status() === 200,
  );
  await option.click();
  await expect(picker).toHaveCount(0);
  await expect(panel.getByTestId('element-transition-section')).toContainText('app desktop');
  await savedResponse;

  // Verify zero topology reload and zero preview rebuild
  await page.waitForTimeout(350);
  expect(calls.filter((name) => name === 'design_get_context')).toEqual([]);
  expect(calls.filter((name) => name === 'design_render')).toEqual([]);
  expect(await frame.locator('iframe').getAttribute('src')).toBe(initialSrc);

  // Click the configured button on canvas -> navigates to app desktop and shows back pill
  await startBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', appDesktopId);
  await expect(page.getByTestId('transition-back-pill')).toContainText('landing desktop');

  // Capture Dark & Light screenshots showing both the back pill and the transition picker UI
  if (captureDir) {
    await mkdir(captureDir, { recursive: true });
    // Select Settings button on app desktop and open transition picker so screenshot shows both Back pill + Picker!
    const appFrame = page.locator(`article[data-artboard-id="${appDesktopId}"]`);
    await expect(appFrame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });
    await appFrame.frameLocator('iframe').getByRole('button', { name: 'Settings', exact: true }).click();
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
      }, theme);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await panel.getByRole('button', { name: 'Переход → Выбрать экран', exact: true }).click();
      await expect(picker).toBeVisible();
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(captureDir, `transitions-${theme}.png`), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
    }
  }

  // Reload confirms persistence, then remove transition via Inspector
  await page.reload();
  const reloadedFrame = page.locator(`article[data-artboard-id="${appDesktopId}"]`);
  await expect(reloadedFrame).toHaveClass(/\bactive\b/);
  await openArtboard(page, design, landingDesktopId);
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  await frame.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true }).click({ modifiers: ['Alt'] });
  await expect(panel.getByTestId('element-transition-section')).toContainText('app desktop');
  await panel.getByRole('button', { name: 'Удалить переход', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Переход → Выбрать экран', exact: true })).toBeVisible();
});

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`Frame export and transition picker accelerate and honor reduced motion in ${theme} ${language}`, async ({ design, page }) => {
      await page.addInitScript(({ theme, language }) => {
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      const frame = await openArtboard(page, design);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const ru = language === 'ru';
      await frame.locator('.artboard-paper').hover();
      const exportTrigger = frame.getByRole('button', { name: ru ? 'Экспорт макета' : 'Export artboard', exact: true });
      await verifyPopupProfile(exportTrigger, '.frame-export-popover');

      await page.getByRole('button', { name: ru ? 'Свойства' : 'Properties', exact: true }).click();
      await frame.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true }).click();
      const targetTrigger = page.getByTestId('element-transition-section')
        .getByRole('button', { name: ru ? 'Переход → Выбрать экран' : 'Transition → Choose screen', exact: true });
      await verifyPopupProfile(targetTrigger, '.transition-picker-popover');

      const picker = page.locator('.transition-picker-popover:not([data-overlay-exit])');
      await targetTrigger.click();
      const saved = page.waitForResponse(response => response.url().endsWith('/design_set_screen_transitions') && response.ok());
      await picker.locator(`[data-target-artboard-id="${appDesktopId}"]`).click();
      await saved;
      const changeTarget = page.getByRole('button', { name: ru ? 'Сменить' : 'Change', exact: true });
      await pauseNextPopupEntrance(page, '.transition-picker-popover');
      await changeTarget.click();
      await expect.poll(() => picker.evaluate(panel => panel.getAnimations().length)).toBe(1);
      const selected = picker.locator(`[data-target-artboard-id="${appDesktopId}"][aria-selected="true"]`);
      const tokens = await selected.evaluate(item => {
        const reference = document.createElement('span');
        reference.style.cssText = 'background-color: var(--accent-soft); color: var(--text-copper-card)';
        item.append(reference);
        const { backgroundColor, color } = getComputedStyle(reference);
        reference.remove();
        return { backgroundColor, color };
      });
      const proof = await expectPopupExit(picker, '.transition-picker-popover');
      expect(proof.first.opacity).toBe(1);
      expect(proof.selectedPaint).toEqual(tokens);
      expect(proof.exitSelectedPaint).toEqual(tokens);
      expect(errors).toEqual([]);
    });
  }
}

async function verifyPopupProfile(trigger: Locator, selector: string) {
  const page = trigger.page();
  await expectReducedPopup(trigger, selector);
  await pauseNextPopupEntrance(page, selector);
  await Promise.all([
    expectPopupExit(page.locator(`${selector}:not([data-overlay-exit])`), selector, { at: 35 }),
    trigger.click(),
  ]);
  await expect(trigger).toBeFocused();
}
