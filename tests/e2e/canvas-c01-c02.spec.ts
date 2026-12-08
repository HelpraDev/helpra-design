import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { artboardSchema } from '../../src/contracts/project.js';
import { test, expect } from './fixture.js';
import { commentsSchema, createComment, threadSchema } from './comments.js';
import { applySchema, contextSchema, validationLimitations, validationSchema } from './schemas.js';
import { expectSelectionMotion } from '../fixtures/selection-motion.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const landingDesktopId = 'artboard-landing-desktop';
const captureDir = process.env.HELPRA_WAVE3_CAPTURE_DIR;

test('C02 saves every stroke when the primary artboard is blank and another is populated', async ({ design, page }) => {
  const { workingCopyId, contentRevision } = design;
  const context = await design.client.operation('design_get_context', { workingCopyId, detail: 'topology' },
    contextSchema.extend({ topology: z.object({ artboards: z.array(z.object({ value: artboardSchema })) }) }));
  const landing = context.topology.artboards.find(({ value }) => value.id === landingDesktopId)?.value;
  if (!landing) throw new Error('Missing Landing artboard');
  const blank = await design.client.operation('design_create_artboard', {
    workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(), pageId: landing.pageId,
    name: 'Mixed drawing blank', mode: 'empty_sketch', viewport: { width: 560, height: 420 },
    placement: { mode: 'exact', x: landing.position.x - 680, y: landing.position.y, avoidOverlap: false },
  }, applySchema.extend({ artboardId: z.string() }));
  let releaseLandingRender = () => {};
  const landingRenderGate = new Promise<void>(resolve => { releaseLandingRender = resolve; });
  await page.route('**/api/operations/design_render', async route => {
    if (route.request().postDataJSON().artboardId === landingDesktopId) await landingRenderGate;
    await route.continue();
  });
  try {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${blank.artboardId}`);
    const frame = (id: string) => page.locator(`article[data-artboard-id="${id}"]`);
    await expect(frame(blank.artboardId)).toHaveClass(/\bactive\b/);
    await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
    await page.getByRole('button', { name: 'По экрану', exact: true }).click();
    const artboardIds = [blank.artboardId, landingDesktopId];
    await expect(frame(blank.artboardId).locator('iframe')).toBeVisible();
    await expect(frame(landingDesktopId).getByRole('button', { name: 'Выбрать рамку: landing desktop' })).toHaveText('Загрузка…');
    await page.getByTestId('tool-pencil').click();
    for (const [index, id] of artboardIds.entries()) {
      const paper = frame(id).locator('.artboard-paper');
      const box = await paper.boundingBox();
      if (!box) throw new Error(`Missing paper bounds for ${id}`);
      const x = box.x + box.width * 0.30;
      const y = box.y + box.height * 0.42;
      await page.mouse.move(x, y);
      await page.mouse.down();
      // Give the blank artboard more sampled points so its layer owns the comment pin.
      await page.mouse.move(x + box.width * (index === 0 ? 0.55 : 0.04), y + 10, { steps: index === 0 ? 16 : 2 });
      await page.mouse.up();
    }
    const strokeIds = await page.getByTestId('pencil-surface').locator('[data-draft-stroke-id]')
      .evaluateAll(paths => paths.map(path => path.getAttribute('data-draft-stroke-id')));
    expect(strokeIds).toHaveLength(2);
    await page.getByTestId('pencil-confirm').click();
    const composer = page.getByTestId('drawing-composer');
    const body = 'Draw across two artboards';
    const field = composer.getByLabel('Текст комментария к рисунку');
    const submit = composer.getByRole('button', { name: 'Сохранить', exact: true });
    await field.fill(body);
    await expect(submit).toBeDisabled();
    await expect(composer).toContainText('Дождитесь готового предпросмотра макета');
    await expect(composer.locator('.drawing-composer-meta')).toHaveText('2 штриха · 2 макета');
    await expect(field).toHaveValue(body);
    const initialComments = await design.client.operation('design_list_comments', { workingCopyId }, commentsSchema);
    expect(initialComments.threads).toHaveLength(0);

    releaseLandingRender();
    await expect(frame(landingDesktopId).locator('iframe')).toBeVisible();
    const savedResponse = page.waitForResponse('**/api/operations/design_create_comment');
    await submit.click();
    expect((await savedResponse).ok()).toBe(true);
    await expect(composer).toHaveCount(0);

    const { threads } = await design.client.operation('design_list_comments', { workingCopyId }, commentsSchema);
    expect(threads).toHaveLength(1);
    const saved = threads[0]?.thread;
    await expect(page.locator('.canvas-thread-popup')).toHaveAttribute('data-thread-id', saved?.id ?? '');
    expect(saved?.target.artboardId).toBe(blank.artboardId);
    const savedLayers = new Map(saved?.drawingGeometry?.layers.map(layer => [
      layer.artboardId, layer.strokes.map(stroke => stroke.id),
    ]));
    expect(savedLayers).toEqual(new Map(artboardIds.map((id, index) => [id, [strokeIds[index]]])));
    expect(saved?.observed.renderId).toEqual(expect.any(String));
  } finally {
    releaseLandingRender();
  }
});

test('floating panels and header buttons share their surfaces in both themes', async ({ design, page }) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));

  const thread = await createComment(design, landingDesktopId);
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landingDesktopId}`);
  await expect(page.locator('article.artboard.active iframe')).toBeVisible();
  await page.locator('.canvas-breadcrumb-trigger').click();
  const nav = page.getByTestId('canvas-nav-panel');
  const comment = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const discussionToggle = page.getByRole('button', { name: 'Все комментарии', exact: true });
  const exportButton = page.getByRole('button', { name: 'Экспорт', exact: true });
  const discussions = page.getByTestId('discussions-panel');
  const inspector = page.getByTestId('minimal-inspector');
  const approvalsToggle = page.getByRole('button', { name: 'На одобрение', exact: true });
  const approvals = page.getByRole('complementary', { name: 'Ревью макетов' });

  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await page.mouse.move(0, 0);
    const panelBackground = await nav.evaluate((el) => getComputedStyle(el).backgroundColor);
    const commentControl = page.locator('.header-comment-control');
    await expect(exportButton).toHaveCSS('background-color', await commentControl.evaluate(el => getComputedStyle(el).backgroundColor));
    const buttonShadow = await exportButton.evaluate(el => getComputedStyle(el).boxShadow);
    expect(buttonShadow).not.toBe('none');
    await expect(commentControl).toHaveCSS('box-shadow', buttonShadow);
    await expectCompactPopup(page.getByTestId('canvas-breadcrumb'), theme, 'lift');
    for (const selector of ['.zoom-control', '.editor-tools']) {
      await expectCompactPopup(page.locator(selector), theme, 'lift');
    }

    await exportButton.hover();
    const hoverOverlay = await exportButton.evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(hoverOverlay).not.toBe('none');
    for (const button of [comment, discussionToggle]) {
      await button.hover();
      await expect(button).toHaveCSS('background-image', hoverOverlay);
    }

    await exportButton.click();
    await expect(exportButton).toHaveAttribute('aria-expanded', 'true');
    await expectCompactPopup(page.locator('.export-menu'), theme);
    await page.mouse.move(0, 0);
    const activeOverlay = await exportButton.evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(activeOverlay).not.toBe('none');
    await exportButton.click();
    await expect(exportButton).toHaveAttribute('aria-expanded', 'false');

    await comment.click();
    await page.mouse.move(0, 0);
    await expect(comment).toHaveAttribute('aria-pressed', 'true');
    await expect(comment).toHaveCSS('background-image', activeOverlay);
    await comment.click();

    await discussionToggle.click();
    await page.mouse.move(0, 0);
    await expect(discussionToggle).toHaveCSS('background-image', activeOverlay);
    await expect(discussions.locator(`[data-thread-id="${thread.id}"]`)).toBeVisible();
    await expect(nav).toBeVisible();
    await expect(discussions).toHaveCSS('background-color', panelBackground);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `floating-discussions-${theme}.png`), animations: 'disabled' });
    }
    await discussionToggle.click();

    await page.getByRole('button', { name: 'Свойства', exact: true }).click();
    await expect(inspector).toHaveCSS('background-color', panelBackground);
    await expect(inspector.locator('.minimal-metric').first()).not.toHaveCSS('background-color', panelBackground);
    if (captureDir) {
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(captureDir, `floating-inspector-${theme}.png`), animations: 'disabled' });
    }
    await inspector.getByRole('button', { name: 'Закрыть панель', exact: true }).click();

    await approvalsToggle.click();
    await expect(approvals).toHaveCSS('background-color', panelBackground);
    await approvalsToggle.click();
  }
  expect(errors).toEqual([]);
});

test('unselected artboard actions stay visible from the preview through the header', async ({ design, page }) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landingDesktopId}`);
  const frame = page.locator(`article[data-artboard-id="${landingDesktopId}"]`);
  await expect(frame).toHaveClass(/\bactive\b/);
  await expect(frame.locator('.preview-host iframe')).toBeVisible();
  await expect(frame.locator('.preview-loading')).toHaveCount(0);
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'Уместить макет', exact: true }).click();

  const play = frame.getByRole('button', { name: 'Открыть макет в просмотре', exact: true });
  const exportButton = frame.getByRole('button', { name: 'Экспорт макета', exact: true });
  const expectActionOpacity = async (opacity: '0' | '1') => {
    await expect(play).toHaveCSS('opacity', opacity, { timeout: 1500 });
    await expect(exportButton).toHaveCSS('opacity', opacity, { timeout: 1500 });
  };
  const paper = await frame.locator('.artboard-paper').boundingBox();
  const title = await frame.locator('.frame-title').boundingBox();
  const action = await play.boundingBox();
  if (!paper || !title || !action) throw new Error('Expected artboard paper, title and action bounds');
  const headerY = action.y + action.height / 2;
  const outsideX = paper.x - 12;
  await page.mouse.click(outsideX, headerY);
  await expect(frame).not.toHaveClass(/\bactive\b/);
  await expectActionOpacity('0');

  const titleRight = title.x + title.width;
  expect(action.x).toBeGreaterThan(titleRight);
  const rowX = (titleRight + action.x) / 2;
  const actionBottom = action.y + action.height;
  expect(paper.y).toBeGreaterThan(actionBottom);
  const gapY = (paper.y + actionBottom) / 2;
  await page.mouse.move(rowX, paper.y + 16);
  await expectActionOpacity('1');
  await page.mouse.move(rowX, gapY, { steps: 8 });
  await expectActionOpacity('1');
  await page.mouse.move(rowX, headerY, { steps: 8 });
  await expectActionOpacity('1');

  for (const y of [headerY, gapY]) {
    await frame.locator('.frame-title').click();
    await expect(frame).toHaveClass(/\bactive\b/);
    await page.mouse.click(rowX, y);
    await expect(frame).not.toHaveClass(/\bactive\b/);
    await expectActionOpacity('1');
  }

  await frame.locator('.frame-title').click();
  await expect(frame).toHaveClass(/\bactive\b/);
  const label = frame.locator('.artboard-label');
  const neutralColor = () => label.evaluate((el) => getComputedStyle(el).color);
  const frameColor = await neutralColor();
  await expect(play).toHaveCSS('color', frameColor);
  await expect(exportButton).toHaveCSS('color', frameColor);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  const lightFrameColor = await neutralColor();
  expect(lightFrameColor).not.toBe(frameColor);
  await expect(play).toHaveCSS('color', lightFrameColor);
  await expect(exportButton).toHaveCSS('color', lightFrameColor);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });

  await exportButton.click();
  const menu = page.getByTestId('frame-export-menu');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await expect(exportButton).not.toHaveCSS('color', frameColor);
  await expect(play).toHaveCSS('color', frameColor);
  await page.mouse.move(outsideX, headerY);
  await expectActionOpacity('1');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(exportButton).toBeFocused();
  await expect(frame).toHaveClass(/\bactive\b/);
  await expect(exportButton).toHaveCSS('color', frameColor);
  await expectActionOpacity('1');
  await page.mouse.click(outsideX, headerY);
  await expectActionOpacity('0');

  await page.mouse.move(rowX, headerY, { steps: 12 });
  await expectActionOpacity('1');
  await frame.locator('.frame-title').click();
  const canvasSpace = page.locator('.canvas-space');
  const beforePan = await canvasSpace.getAttribute('style');
  await page.mouse.move(rowX, gapY);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(rowX + 24, gapY + 18);
  await page.mouse.up({ button: 'right' });
  await expect(canvasSpace).not.toHaveAttribute('style', beforePan ?? '');
  await expect(frame).toHaveClass(/\bactive\b/);
  await expectActionOpacity('1');
  await play.hover();
  await page.mouse.down();
  await expect(play).not.toHaveCSS('color', frameColor);
  await expect(exportButton).toHaveCSS('color', frameColor);
  await page.mouse.up();
  const preview = page.getByTestId('fullscreen-play-overlay');
  await expect(preview).toHaveAttribute('data-artboard-id', landingDesktopId);
  expect(errors).toEqual([]);
});

test('the frame export menu supports keyboard navigation and returns focus', async ({ design, page }) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landingDesktopId}`);
  const frame = page.locator(`article[data-artboard-id="${landingDesktopId}"]`);
  const trigger = frame.getByRole('button', { name: 'Экспорт макета', exact: true });
  await expect(frame.locator('[data-preview-layer="current"]')).toBeVisible();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  await frame.locator('.frame-title').press('Shift+Digit1');
  await trigger.press('Enter');
  const menu = page.getByTestId('frame-export-menu');
  const items = menu.getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('End');
  await expect(items.last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(items.last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(items.first()).toBeFocused();
  await items.nth(1).evaluate(item => item.setAttribute('disabled', ''));
  await page.keyboard.press('ArrowDown');
  await expect(items.last()).toBeFocused();
  await page.emulateMedia({ forcedColors: 'active' });
  await expect(items.last()).toHaveCSS('outline-width', '1px');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('Fit Screen reclaims the navigation panel space while the panel exits', async ({ design, page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landingDesktopId}`);
  const workspace = page.locator('.workspace');
  await expect(workspace).not.toHaveAttribute('data-canvas-opening');
  const transform = () => workspace.locator('.canvas-space').evaluate(el => el.getAttribute('style'));
  await workspace.focus();
  await page.keyboard.press('Shift+Digit1');
  const fullWidth = await transform();
  const trigger = page.locator('.canvas-breadcrumb-trigger');
  await trigger.click();
  const nav = page.getByTestId('canvas-nav-panel');
  await expect(nav).toBeVisible();
  await trigger.focus();
  await page.keyboard.press('Shift+Digit1');
  expect(await transform()).not.toBe(fullWidth);
  const duringExit = await trigger.evaluate(el => new Promise<string | null>((resolve, reject) => {
    const panel = document.querySelector('[data-testid="canvas-nav-panel"]');
    const wrapper = panel?.closest('.canvas-panel-transition');
    if (!wrapper) { reject(new Error('Missing navigation panel wrapper')); return; }
    const observer = new MutationObserver(() => {
      if (!wrapper.hasAttribute('inert')) return;
      observer.disconnect();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: '!', code: 'Digit1', shiftKey: true, bubbles: true, cancelable: true }));
      resolve(document.querySelector('.canvas-space')?.getAttribute('style') ?? null);
    });
    observer.observe(wrapper, { attributes: true, attributeFilter: ['inert'] });
    if (el instanceof HTMLButtonElement) el.click();
  }));
  expect(duringExit).toBe(fullWidth);
  await expect(nav).toHaveCount(0);
});

test('Wave 3 C01 open canvas, unified nav, minimalist inspector borderRadius, and C02 drawing + eraser + delete', async ({
  design,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landingDesktopId}`);

  const frame = page.locator(`article[data-artboard-id="${landingDesktopId}"]`);
  await expect(frame).toHaveClass(/\bactive\b/, { timeout: 30_000 });
  await expect(frame.locator('iframe')).toHaveCount(1, { timeout: 30_000 });
  await expect(frame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });

  // 1. Header project menu has NO language selector (moved to Home H01/H02)
  await page.locator('.project-menu-toggle').click();
  const projectMenu = page.locator('.project-menu');
  await expect(projectMenu).toBeVisible();
  await expect(projectMenu.getByRole('button', { name: 'Все проекты', exact: true })).toBeVisible();
  await expect(projectMenu.locator('select')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(projectMenu).toBeHidden();
  await expect(frame).toHaveClass(/\bactive\b/);
  await page.locator('.project-menu-toggle').click();
  await frame.locator('iframe').focus();
  await expect(projectMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(projectMenu).toBeHidden();
  await expect(frame).toHaveClass(/\bactive\b/);

  // 2. Top-left 3-level breadcrumb & unified left navigation panel
  const breadcrumb = page.getByTestId('canvas-breadcrumb');
  await expect(breadcrumb).toBeVisible();
  await breadcrumb.locator('.canvas-breadcrumb-trigger').click();
  const navPanel = page.getByTestId('canvas-nav-panel');
  await expect(navPanel).toBeVisible();
  await expect(navPanel.locator('select')).toHaveCount(0);
  await expect(navPanel.getByRole('region', { name: 'Макеты страницы' })).not.toContainText(/\d+×\d+/);
  const canvasSwitcher = navPanel.getByRole('button', { name: 'Холсты', exact: true });
  await canvasSwitcher.click();
  const canvasMenu = navPanel.locator('.canvas-switch-menu');
  await expect(canvasMenu.getByRole('button', { name: 'Client app', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(canvasMenu).toBeHidden();
  await expect(navPanel).toBeVisible();

  // Last-page delete must be disabled when canvas has 1 page; Escape closes ONLY the page menu, not CanvasNavPanel
  const initialPageRow = navPanel.locator('.canvas-nav-page-row').first();
  const pageActions = page.locator('.context-menu-page-actions');
  await initialPageRow.hover();
  await initialPageRow.locator('.canvas-nav-more-btn').click();
  await expect(pageActions.getByRole('menuitem', { name: 'Удалить', exact: true })).toBeDisabled();
  await frame.locator('iframe').focus();
  await expect(frame.locator('iframe')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(pageActions).toHaveCount(0);
  await expect(navPanel).toBeVisible();
  await expect(frame).toHaveClass(/\bactive\b/);

  // Add a second (empty) page, verify empty-page reload persistence, rename it inline, move it up, then delete it cleanly
  await navPanel.getByRole('button', { name: 'Новая страница', exact: true }).click();
  await expect(navPanel.locator('.canvas-nav-page-row')).toHaveCount(2, { timeout: 15_000 });
  const newPageId = await navPanel.locator('.canvas-nav-page-row').nth(1).getAttribute('data-page-id');
  await expect.poll(() => new URL(page.url()).searchParams.get('pageId')).toBe(newPageId);
  await page.reload();
  await expect(breadcrumb).toContainText('Страница 2', { timeout: 15_000 });
  await breadcrumb.locator('.canvas-breadcrumb-trigger').click();
  await expect(navPanel).toBeVisible();
  await canvasSwitcher.click();
  await canvasMenu.getByRole('button', { name: 'Все страницы', exact: true }).click();
  await expect(breadcrumb).toContainText('Все страницы');
  await expect(navPanel.getByRole('region', { name: 'Все макеты', exact: true })).toContainText('landing desktop');
  const addedRow = navPanel.locator('.canvas-nav-page-row').nth(1);
  await addedRow.getByRole('button', { name: 'Страница 2', exact: true }).click();
  await expect(addedRow.getByRole('button', { name: 'Страница 2', exact: true })).toHaveAttribute('aria-current', 'page');
  await addedRow.hover();
  await addedRow.getByRole('button', { name: 'Страница 2', exact: true }).click({ button: 'right' });
  await pageActions.getByRole('menuitem', { name: 'Переименовать', exact: true }).click();
  const renameInput = navPanel.getByLabel('Новое название страницы');
  await renameInput.fill('Черновик C01');
  await renameInput.press('Enter');
  await expect(navPanel.locator('.canvas-nav-page-row').nth(1)).toContainText('Черновик C01', { timeout: 15_000 });

  // Reorder up
  const renamedRow = navPanel.locator('.canvas-nav-page-row').nth(1);
  await renamedRow.hover();
  await renamedRow.locator('.canvas-nav-more-btn').click();
  await pageActions.getByRole('menuitem', { name: 'Поднять выше', exact: true }).click();
  await expect(navPanel.locator('.canvas-nav-page-row').first()).toContainText('Черновик C01', { timeout: 15_000 });

  // Delete the temporary page so canvas returns to original state
  const movedRow = navPanel.locator('.canvas-nav-page-row').first();
  await movedRow.hover();
  await movedRow.locator('.canvas-nav-more-btn').click();
  const deleteMenuBtn = pageActions.getByRole('menuitem', { name: 'Удалить', exact: true });
  await expect(deleteMenuBtn).toBeEnabled();
  await deleteMenuBtn.click();
  await expect(navPanel.locator('.canvas-nav-page-row')).toHaveCount(1, { timeout: 15_000 });

  // The navigation panel keeps its switcher and selected row distinguishable in both themes.
  await page.mouse.move(0, 0);
  if (captureDir) await mkdir(captureDir, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const panelBackground = await navPanel.evaluate(element => getComputedStyle(element).backgroundColor);
    await page.mouse.move(0, 0);
    if (theme === 'light') await expect(navPanel.locator('.canvas-nav-head')).toHaveCSS('background-color', 'rgb(237, 234, 229)');
    await expect(canvasSwitcher).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(navPanel.locator('.canvas-nav-page-row.selected')).not.toHaveCSS('background-color', panelBackground);
    if (captureDir) {
      await page.screenshot({
        path: join(captureDir, theme === 'light' ? 'cleanup-wave3-c01-light.png' : 'canvas-nav-dark.png'),
        animations: 'disabled',
      });
      await navPanel.screenshot({ path: join(captureDir, `canvas-nav-panel-${theme}.png`) });
    }
  }

  // Close unified left nav
  await navPanel.getByRole('button', { name: 'Скрыть навигацию', exact: true }).click();
  await expect(navPanel).toHaveCount(0);

  // 2b. Per-frame Fullscreen Play (including Escape from inside iframe) & per-frame single-artboard HTML/CSS Export menu
  await frame.locator('.artboard-paper').hover();
  await frame.getByRole('button', { name: 'Открыть макет в просмотре', exact: true }).click();
  const fsOverlay = page.getByTestId('fullscreen-play-overlay');
  await expect(fsOverlay).toBeVisible();
  await expect(fsOverlay).toHaveAttribute('data-artboard-id', landingDesktopId);
  const fsIframeBody = fsOverlay.frameLocator('iframe').locator('body');
  await expect(fsIframeBody).toBeVisible({ timeout: 20_000 });
  await fsIframeBody.click({ position: { x: 20, y: 20 } });
  await page.keyboard.press('Escape');
  await expect(fsOverlay).toHaveCount(0);
  await expect(frame).toHaveClass(/\bactive\b/);

  await frame.locator('.artboard-paper').hover();
  await frame.getByRole('button', { name: 'Экспорт макета', exact: true }).click();
  const frameExportMenu = page.getByTestId('frame-export-menu');
  await expect(frameExportMenu).toBeVisible();
  await expect(frameExportMenu.getByRole('menuitem', { name: 'PNG · 1×', exact: true })).toBeVisible();
  await expect(frameExportMenu.getByRole('menuitem', { name: 'PNG · 2×', exact: true })).toBeVisible();
  const htmlExportItem = frameExportMenu.getByRole('menuitem', { name: 'HTML / CSS (.zip)', exact: true });
  await expect(htmlExportItem).toBeVisible();
  const htmlExportReq = page.waitForRequest(
    (req) => req.url().endsWith('/api/operations/design_export'),
  );
  const htmlExportRes = page.waitForResponse(
    (res) => res.url().endsWith('/api/operations/design_export') && res.status() === 200,
  );
  const htmlDownload = page.waitForEvent('download');
  await htmlExportItem.click();
  const exportReq = await htmlExportReq;
  expect(exportReq.postDataJSON()).toMatchObject({
    format: 'html',
    scope: { kind: 'artboards', ids: [landingDesktopId] },
  });
  const exportPayload = (await (await htmlExportRes).json()) as {
    ok: boolean;
    data?: { mapping?: Array<{ artboardId: string }> };
  };
  expect(exportPayload.ok).toBe(true);
  expect(exportPayload.data?.mapping?.map((m) => m.artboardId)).toEqual([landingDesktopId]);
  await htmlDownload;
  await expect(frameExportMenu).toHaveCount(0);

  // 3. Minimalist Inspector (no tabs, no DOM tree) + borderRadius persistence
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const inspector = page.getByTestId('minimal-inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('.inspector-tabs')).toHaveCount(0);
  await expect(inspector.locator('.dom-tree')).toHaveCount(0);
  await expect(inspector).toContainText('Положение');
  await expect(inspector).toContainText('Размер');
  await expect(inspector).toContainText('Скругление');
  await expect(inspector).toContainText('--window');

  const radius24 = inspector.locator('button[data-radius="24"]');
  const saveRadius = page.waitForResponse(
    (res) => res.url().endsWith('/design_set_artboard_appearance') && res.status() === 200,
  );
  await radius24.click();
  await saveRadius;
  await expect(radius24).toHaveAttribute('aria-pressed', 'true');
  await expect(frame.locator('.artboard-paper')).toHaveCSS('border-radius', '24px');

  // Verify persistence across reload
  await page.reload();
  await expect(frame).toHaveClass(/\bactive\b/, { timeout: 30_000 });
  await expect(frame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });
  await expect(frame.locator('.artboard-paper')).toHaveCSS('border-radius', '24px');

  // Re-open minimalist Inspector and set canonical 16px before Dark C01 screenshot
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  await expect(inspector).toBeVisible();
  const radius16 = inspector.locator('button[data-radius="16"]');
  const restoreRadius = page.waitForResponse(
    (res) => res.url().endsWith('/design_set_artboard_appearance') && res.status() === 200,
  );
  await radius16.click();
  await restoreRadius;
  await expect(frame.locator('.artboard-paper')).toHaveCSS('border-radius', '16px');

  // Capture Dark «Графит» C01 screenshot with minimalist Inspector open
  if (captureDir) {
    await page.waitForTimeout(200);
    await page.screenshot({
      path: join(captureDir, 'cleanup-wave3-c01-dark.png'),
      animations: 'disabled',
    });
  }

  // Close Inspector and reload so landing-desktop renders at the restored contentRevision before C02 drawing flow
  await inspector.getByRole('button', { name: 'Закрыть панель', exact: true }).click();
  await expect(inspector).toHaveCount(0);
  await page.reload();
  await expect(frame).toHaveClass(/\bactive\b/, { timeout: 30_000 });
  await expect(frame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');

  // 4. C02 Drawing tool: draw two widths, capture C02 Dark, cut the blue stroke, save.
  await page.getByTestId('tool-pencil').click();
  const pencilControls = page.getByTestId('pencil-controls');
  await expect(pencilControls).toBeVisible();
  await expect(page.getByTestId('pencil-confirm')).toBeDisabled();
  const drawingTools = page.getByTestId('drawing-tools');
  await expectSelectionMotion(drawingTools, () => drawingTools.getByTestId('pencil-line').click());
  await expectSelectionMotion(drawingTools, () => drawingTools.getByTestId('tool-pencil').click());

  const paperBox = await frame.locator('.artboard-paper').boundingBox();
  if (!paperBox) throw new Error('Expected artboard-paper bounding box');
  const sx = paperBox.x + paperBox.width * 0.28;
  const sy = paperBox.y + paperBox.height * 0.30;

  // Draw stroke 1 (copper)
  await pencilControls.locator('[data-pencil-width="2"]').click();
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 80, sy + 20, { steps: 6 });
  await page.mouse.move(sx + 140, sy + 70, { steps: 6 });
  await page.mouse.up();

  // Switch to blue swatch and draw stroke 2
  await pencilControls.locator('button[data-color="blue"]').click();
  await expectSelectionMotion(pencilControls.locator('.pencil-widths'),
    () => pencilControls.locator('[data-pencil-width="14"]').click());
  const s2x = paperBox.x + paperBox.width * 0.55;
  const s2y = paperBox.y + paperBox.height * 0.48;
  await page.mouse.move(s2x, s2y);
  await page.mouse.down();
  await page.mouse.move(s2x + 70, s2y + 45, { steps: 6 });
  await page.mouse.up();

  const draftStrokes = page.locator('[data-draft-stroke-id]');
  await expect(draftStrokes).toHaveCount(2);
  await expect(draftStrokes.nth(0)).toHaveAttribute('stroke-width', '2');
  await expect(draftStrokes.nth(1)).toHaveAttribute('stroke-width', '14');
  await expect(page.getByTestId('pencil-confirm')).toBeEnabled();

  // Capture C02 Drawing Dark screenshot while active with 2 colored strokes
  if (captureDir) {
    await page.waitForTimeout(150);
    await page.screenshot({
      path: join(captureDir, 'cleanup-wave3-c02-drawing-dark.png'),
      animations: 'disabled',
    });
  }

  // One fast move crosses the middle of stroke 2 between both pointer samples.
  await page.getByTestId('pencil-eraser').click();
  await pencilControls.locator('[data-pencil-width="2"]').click();
  await page.mouse.move(s2x + 35, s2y - 4);
  await page.mouse.down();
  await page.mouse.move(s2x + 35, s2y + 49);
  await page.mouse.up();
  await expect(draftStrokes).toHaveCount(3);
  await expect(page.locator('[data-draft-stroke-id][stroke-width="14"]')).toHaveCount(2);

  // Confirm drawing & submit explanation comment
  await page.getByTestId('pencil-confirm').click();
  const composer = page.getByTestId('drawing-composer');
  await expect(composer).toBeVisible();
  await expect(draftStrokes).toHaveCount(3);
  await composer.getByLabel('Текст комментария к рисунку').fill('Подвинуть заголовок и кнопку');
  const createRes = page.waitForResponse(
    (res) => res.url().endsWith('/design_create_comment') && res.status() === 200,
  );
  await composer.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await createRes;

  await expect(pencilControls).toHaveCount(0);
  await expect(page.locator('[data-drawing-thread-id]')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('[data-drawing-thread-id] path')).toHaveCount(3);
  await expect(page.locator('[data-drawing-thread-id] path[stroke-width="14"]')).toHaveCount(2);

  // 5. Cold discussion click from another canvas centers the live pin in usable canvas area clear of DiscussionsPanel
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-app-desktop`);
  await expect(page.locator('article[data-artboard-id="artboard-app-desktop"]')).toHaveClass(/\bactive\b/, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
  const discussions = page.getByTestId('discussions-panel');
  await expect(discussions).toBeVisible();
  const row = discussions.locator('.discussion-row').first();
  await expect(row).toContainText('Подвинуть заголовок и кнопку');
  await expect(row.locator('.discussion-drawing-pill')).toHaveText('Рисунок');
  // No "Ответить" button inside the list item
  await expect(row.getByRole('button', { name: /Ответить/i })).toHaveCount(0);

  await row.locator('.discussion-row-body').click();
  await expect(frame).toHaveClass(/\bactive\b/, { timeout: 30_000 });
  await expect(frame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });
  const pinMarker = page.locator('.comment-pin.selected').first();
  await expect(pinMarker).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => page.evaluate(() => {
    const ws = document.querySelector('.workspace')?.getBoundingClientRect();
    const drawer = document.querySelector('[data-testid="discussions-panel"]')?.getBoundingClientRect();
    const pin = document.querySelector('.comment-pin.selected')?.getBoundingClientRect();
    if (!ws || !drawer || !pin) return false;
    const usableCenterX = (ws.left + 40 + drawer.left - 12) / 2;
    const pinCenterX = pin.left + pin.width / 2;
    return Math.abs(pinCenterX - usableCenterX) < 40 && pin.right < drawer.left;
  }), { timeout: 10_000 }).toBe(true);

  const deleteRes = page.waitForResponse(
    (res) => res.url().endsWith('/design_delete_comment') && res.status() === 200,
  );
  await row.getByRole('button', { name: 'Удалить обсуждение', exact: true }).click();
  await deleteRes;
  await expect(discussions.locator('.discussion-row')).toHaveCount(0, { timeout: 15_000 });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

for (const status of ['resolved', 'addressed'] as const) {
  test(`shows the pin and C02 drawing of a ${status} discussion on demand`, async ({ design, page }) => {
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landingDesktopId}`);
    const frame = page.locator(`article[data-artboard-id="${landingDesktopId}"]`);
    await expect(frame.locator('iframe')).toBeVisible();
    await expect(frame.locator('.preview-loading')).toHaveCount(0);
    await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
    await page.getByRole('button', { name: 'Уместить макет', exact: true }).click();
    await page.getByTestId('tool-pencil').click();
    const paper = await frame.locator('.artboard-paper').boundingBox();
    if (!paper) throw new Error('Expected artboard paper bounds');
    await page.mouse.move(paper.x + paper.width * 0.25, paper.y + paper.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(paper.x + paper.width * 0.4, paper.y + paper.height * 0.35, { steps: 8 });
    await page.mouse.up();
    await page.getByTestId('pencil-confirm').click();

    const body = 'Проверить видимость сохранённого рисунка';
    const composer = page.getByTestId('drawing-composer');
    await composer.getByLabel('Текст комментария к рисунку').fill(body);
    await composer.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(composer).toHaveCount(0);

    const stroke = page.locator('[data-drawing-thread-id] path');
    const detail = page.getByRole('region', { name: 'Обсуждение комментария' });
    const allComments = page.getByRole('button', { name: 'Все комментарии', exact: true });
    const discussions = page.getByTestId('discussions-panel');
    const row = discussions.locator('.discussion-row').filter({ hasText: body });
    const pin = page.locator('.comment-pin[data-thread-id]');
    const openDetail = row.getByRole('button', { name: new RegExp(body) });
    const reopen = row.getByRole('button', { name: 'Открыть снова', exact: true });
    const closeDetail = detail.getByRole('button', { name: 'Закрыть комментарий', exact: true });
    const closePanel = discussions.getByRole('button', { name: 'Закрыть панель', exact: true });

    await expect(stroke).toBeVisible();
    await expect(pin).toBeVisible();
    await allComments.click();
    if (status === 'resolved') {
      await detail.locator('footer').getByRole('button', { name: 'Решить', exact: true }).click();
    } else {
      const { workingCopyId, contentRevision } = design;
      const { threads } = await design.client.operation('design_list_comments', { workingCopyId }, commentsSchema);
      const thread = threads[0]?.thread;
      if (!thread) throw new Error('Expected saved drawing thread');
      const validation = await design.agent.operation('design_validate', {
        workingCopyId, contentRevision, scope: thread.changeScope, visual: true,
      }, validationSchema);
      await design.agent.operation('design_mark_addressed', {
        workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, contentRevision,
        validationId: validation.id, captureIds: validation.captureIds,
        summary: 'Validated the drawing target.', limitations: validationLimitations(validation),
      }, threadSchema);
    }
    await expect(row).toHaveClass(new RegExp(`\\b${status}\\b`));
    if (status === 'addressed') await closeDetail.click();

    async function expectHidden() {
      await expect(detail).toHaveCount(0);
      await expect(pin).toHaveCount(0);
      await expect(stroke).toHaveCount(0);
    }

    async function expectSelected() {
      await openDetail.click();
      await allComments.hover();
      await expect(detail).toBeVisible();
      await expect(pin).toBeVisible();
      await expect(pin).toHaveAttribute('aria-pressed', 'true');
      await expect(stroke).toBeVisible();
      await expect(page.locator('[data-drawing-thread-id]')).toHaveClass(/\bactive\b/);
    }

    const canvasSpace = page.locator('.canvas-space');
    await expectHidden();
    const cameraBefore = await canvasSpace.evaluate(canvas => getComputedStyle(canvas).transform);
    await row.hover();
    await expect(pin).toBeVisible();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(stroke).toBeVisible();
    await expect(detail).toHaveCount(0);
    await expect(canvasSpace).toHaveCSS('transform', cameraBefore);
    await allComments.hover();
    await expectHidden();

    await expectSelected();
    await expect.poll(() => canvasSpace.evaluate(canvas => getComputedStyle(canvas).transform)).not.toBe(cameraBefore);
    await closeDetail.click();
    await expectHidden();

    await expectSelected();
    await page.keyboard.press('Escape');
    await expectHidden();
    await expect(discussions).toHaveCount(0);
    await allComments.click();

    // Previewing a closed row also works when the comment tool is off.
    await row.hover();
    await expect(pin).toBeVisible();
    await expect(stroke).toBeVisible();
    await allComments.hover();
    await expectHidden();

    await expectSelected();
    await page.locator('.workspace').click({ position: { x: 8, y: 120 } });
    await expectHidden();

    await expectSelected();
    await (status === 'resolved' ? closePanel : allComments).click();
    await expectHidden();

    await allComments.click();
    if (status === 'resolved') {
      await reopen.click();
    } else {
      await expectSelected();
      await detail.getByRole('button', { name: 'Контекст и проверка', exact: true }).click();
      await expect(detail.locator('.comment-advanced-content > .badge')).toHaveText('Ждёт проверки');
      await detail.getByRole('button', { name: 'Вернуть в работу', exact: true }).click();
    }
    await expect(row).toHaveClass(/\bopen\b/);
    await expect(pin).toBeVisible();
    await expect(stroke).toBeVisible();
    await row.getByRole('button', { name: 'Закрыть обсуждение', exact: true }).click();
    await expect(reopen).toBeVisible();
    await allComments.hover();
    await expectHidden();
    await row.getByRole('button', { name: 'Удалить обсуждение', exact: true }).click();
    await expect(stroke).toHaveCount(0);
    await expect(pin).toHaveCount(0);
    await expect(row).toHaveCount(0);

    await page.reload();
    await expect(frame.locator('iframe')).toBeVisible();
    await allComments.click();
    await expect(discussions.getByText(/^Пока нет обсуждений\./)).toBeVisible();
    await expect(stroke).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('cold discussion click centers settled live pin for both ordinary node anchor and explicit exact anchor remap', async ({
  design,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  const renderSchema = z.object({
    renderId: z.string(),
    contentRevision: z.string(),
    theme: z.enum(['light', 'dark']),
    viewport: z.object({ width: z.number(), height: z.number() }),
    scenario: z.string(),
  });
  const inspectSchema = z.object({
    dom: z.object({
      nodes: z.array(z.object({
        nodeId: z.string().optional(),
        instanceId: z.string().optional(),
        rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
      })),
    }),
  });
  const threadSchema = z.object({ id: z.string() });

  const render = await design.client.operation(
    'design_render',
    { workingCopyId: design.workingCopyId, artboardId: landingDesktopId },
    renderSchema,
  );
  const inspected = await design.client.operation(
    'design_inspect',
    { workingCopyId: design.workingCopyId, artboardId: landingDesktopId, renderId: render.renderId, view: 'full' },
    inspectSchema,
  );
  const authoredNodes = inspected.dom.nodes.filter(
    (n): n is typeof n & { nodeId: string } =>
      Boolean(n.nodeId) && !n.instanceId && n.rect.width > 0 && n.rect.height > 0,
  );
  const distinctById = [...new Map(authoredNodes.map((n) => [n.nodeId, n])).values()];
  const nodeA = distinctById[0];
  const nodeB = distinctById.find(
    (n) =>
      nodeA &&
      n.nodeId !== nodeA.nodeId &&
      Math.hypot(n.rect.x + n.rect.width - (nodeA.rect.x + nodeA.rect.width), n.rect.y - nodeA.rect.y) > 80,
  ) ?? distinctById[1];
  if (!nodeA || !nodeB) throw new Error('Expected at least two distinct authored nodes on landing desktop');

  // Thread 1: ordinary authored node anchor
  const ordinaryThread = await design.client.operation(
    'design_create_comment',
    {
      workingCopyId: design.workingCopyId,
      target: {
        projectId: design.projectId,
        artboardId: landingDesktopId,
        kind: 'node',
        nodeId: nodeA.nodeId,
      },
      observed: {
        contentRevision: render.contentRevision,
        renderId: render.renderId,
        theme: render.theme,
        viewport: render.viewport,
        scenario: render.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Ordinary node pin check',
    },
    threadSchema,
  );

  // Thread 2: explicit exact anchor remap from legacy-remapped-node -> nodeB
  const remappedThread = await design.client.operation(
    'design_create_comment',
    {
      workingCopyId: design.workingCopyId,
      target: {
        projectId: design.projectId,
        artboardId: landingDesktopId,
        kind: 'node',
        nodeId: nodeA.nodeId,
      },
      observed: {
        contentRevision: render.contentRevision,
        renderId: render.renderId,
        theme: render.theme,
        viewport: render.viewport,
        scenario: render.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Remapped node pin check',
    },
    threadSchema,
  );
  const remappedThreadFile = join(design.projectRoot, '.system', 'review', 'threads', `${remappedThread.id}.json`);
  const remappedJson = JSON.parse(await readFile(remappedThreadFile, 'utf8')) as {
    target: { nodeId: string };
  };
  remappedJson.target.nodeId = 'legacy-remapped-node';
  await writeFile(remappedThreadFile, JSON.stringify(remappedJson, null, 2), 'utf8');
  await writeFile(
    join(design.projectRoot, '.system', 'review', 'anchor-map.json'),
    JSON.stringify({
      schemaVersion: 1,
      mappings: [{
        from: {
          projectId: design.projectId,
          artboardId: landingDesktopId,
          kind: 'node',
          nodeId: 'legacy-remapped-node',
        },
        to: {
          projectId: design.projectId,
          artboardId: landingDesktopId,
          kind: 'node',
          nodeId: nodeB.nodeId,
        },
        author: 'agent',
        reason: 'Explicit refactor remap',
      }],
    }, null, 2),
    'utf8',
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  const assertColdPinCentered = async (threadId: string) => {
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-app-desktop`);
    await expect(page.locator('article[data-artboard-id="artboard-app-desktop"]')).toHaveClass(/\bactive\b/, { timeout: 30_000 });
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const discussions = page.getByTestId('discussions-panel');
    await expect(discussions).toBeVisible();
    const row = discussions.locator(`.discussion-row[data-thread-id="${threadId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.locator('.discussion-row-body').click();

    const frame = page.locator(`article[data-artboard-id="${landingDesktopId}"]`);
    await expect(frame).toHaveClass(/\bactive\b/, { timeout: 30_000 });
    await expect(frame.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });
    const pin = page.locator(`.comment-pin.selected[data-thread-id="${threadId}"]`);
    await expect(pin).toBeVisible({ timeout: 15_000 });

    await expect.poll(async () => page.evaluate((id) => {
      const ws = document.querySelector('.workspace')?.getBoundingClientRect();
      const drawer = document.querySelector('[data-testid="discussions-panel"]')?.getBoundingClientRect();
      const marker = document.querySelector(`.comment-pin.selected[data-thread-id="${id}"]`)?.getBoundingClientRect();
      if (!ws || !drawer || !marker) return null;
      const usableCenterX = (ws.left + 40 + drawer.left - 12) / 2;
      const usableCenterY = ws.top + (ws.height + 20) / 2;
      const dx = Math.abs(marker.left + marker.width / 2 - usableCenterX);
      const dy = Math.abs(marker.top + marker.height / 2 - usableCenterY);
      return {
        centered: dx < 16 && dy < 16,
        clearsDrawer: marker.right < drawer.left,
      };
    }, threadId), { timeout: 10_000 }).toEqual({
      centered: true,
      clearsDrawer: true,
    });

    await page.waitForTimeout(300);
    const settled = await page.evaluate((id) => {
      const ws = document.querySelector('.workspace')?.getBoundingClientRect();
      const drawer = document.querySelector('[data-testid="discussions-panel"]')?.getBoundingClientRect();
      const marker = document.querySelector(`.comment-pin.selected[data-thread-id="${id}"]`)?.getBoundingClientRect();
      if (!ws || !drawer || !marker) return { dx: 999, dy: 999, clearsDrawer: false };
      const usableCenterX = (ws.left + 40 + drawer.left - 12) / 2;
      const usableCenterY = ws.top + (ws.height + 20) / 2;
      return {
        dx: Math.abs(marker.left + marker.width / 2 - usableCenterX),
        dy: Math.abs(marker.top + marker.height / 2 - usableCenterY),
        clearsDrawer: marker.right < drawer.left,
      };
    }, threadId);
    expect(settled.clearsDrawer).toBe(true);
    expect(settled.dx).toBeLessThan(16);
    expect(settled.dy).toBeLessThan(16);
  };

  await assertColdPinCentered(ordinaryThread.id);
  await assertColdPinCentered(remappedThread.id);

  // Interruption regression: clicking Zoom In during a pin flight cancels the flight and is NOT overwritten
  const zoomButton = page.getByRole('button', { name: 'Масштаб', exact: true });
  await zoomButton.click();
  await page.getByRole('button', { name: '25%', exact: true }).click();
  await expect(zoomButton).toHaveText('25%');

  const discussions = page.getByTestId('discussions-panel');
  const ordinaryRow = discussions.locator(`.discussion-row[data-thread-id="${ordinaryThread.id}"]`);
  await ordinaryRow.locator('.discussion-row-body').click();
  // Immediately interrupt the active pin flight with Zoom In
  await zoomButton.click();
  await page.getByRole('button', { name: 'Увеличить масштаб', exact: true }).click();
  const zoomAfterInterrupt = await page.locator('.canvas-space').evaluate((el) => el.getAttribute('style'));
  const labelAfterInterrupt = await zoomButton.textContent();
  await page.waitForTimeout(500);
  expect(await zoomButton.textContent()).toBe(labelAfterInterrupt);
  expect(await page.locator('.canvas-space').evaluate((el) => el.getAttribute('style'))).toBe(zoomAfterInterrupt);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
