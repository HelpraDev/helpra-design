import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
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
  const settingsBtn = appFrame.frameLocator('iframe').getByRole('button', { name: 'Settings', exact: true });
  await settingsBtn.click();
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
  const backPill = page.getByTestId('transition-back-pill');

  // 1. data-design-link
  await frame.frameLocator('iframe').getByRole('button', { name: 'Open App Link', exact: true }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', appDesktopId);
  await backPill.getByRole('button', { name: /Назад: landing desktop/ }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingDesktopId);

  // 2. data-navigate-to
  await frame.frameLocator('iframe').getByRole('button', { name: 'Open Admin Nav', exact: true }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', adminDesktopId);
  await backPill.getByRole('button', { name: /Назад: landing desktop/ }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', landingDesktopId);

  // 3. href="#artboard:..."
  await frame.frameLocator('iframe').getByRole('link', { name: 'Open Mobile Hash', exact: true }).click();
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
