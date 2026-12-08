import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { annotationListResultSchema } from '../../src/contracts/annotations.js';
import { selectPage, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { createComment } from './comments.js';
import { expect, test } from './fixture.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { applySchema } from './schemas.js';

const artboardId = 'artboard-landing-desktop';
const approvalIds = [artboardId, 'artboard-landing-mobile', 'artboard-app-desktop'];

async function placeTextAnnotation(page: Page, y: number) {
  await page.getByRole('toolbar').getByRole('button', { name: 'Текст', exact: true }).click();
  await expect(page.locator('.workspace')).toHaveClass(/placing-annotation/);
  await page.mouse.click(56, y);
  const input = page.getByRole('textbox', { name: 'Редактировать текст', exact: true });
  await expect(input).toBeFocused();
  return input;
}

async function centerOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Missing element bounds');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function expectLifted(surface: Locator, theme: 'dark' | 'light'): Promise<void> {
  await expectCompactPopup(surface, theme, 'lift');
  const pseudoFrames = await surface.evaluate(element => ['::before', '::after'].flatMap(pseudo => {
    const style = getComputedStyle(element, pseudo);
    if (style.content === 'none' || style.content === 'normal') return [];
    const border = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
      .some(width => width !== '0px');
    const outline = style.outlineStyle !== 'none' && style.outlineWidth !== '0px';
    return border || style.boxShadow !== 'none' || outline ? [pseudo] : [];
  }));
  expect(pseudoFrames).toEqual([]);
  if (!await surface.evaluate(element => element.matches(':focus-visible'))) {
    await expect(surface).toHaveCSS('outline-style', 'none');
  }

  await expect.poll(() => surface.evaluate(element => {
    // Three CSS pixels cover the paint extent of the lift token in both themes.
    const shadowMargin = 3;
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const clippedX = (start: number, end: number) => left - shadowMargin < start || right + shadowMargin > end;
    const clippedY = (start: number, end: number) => top - shadowMargin < start || bottom + shadowMargin > end;
    if (clippedX(0, document.documentElement.clientWidth) || clippedY(0, document.documentElement.clientHeight)) {
      return 'viewport';
    }
    if (element.matches(':popover-open')) return null;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const { overflowX, overflowY, display } = getComputedStyle(parent);
      if (display === 'contents') continue;
      const box = parent.getBoundingClientRect();
      const x = box.left + parent.clientLeft;
      const y = box.top + parent.clientTop;
      if ((overflowX !== 'visible' && clippedX(x, x + parent.clientWidth)) ||
          (overflowY !== 'visible' && clippedY(y, y + parent.clientHeight))) {
        return parent.className || parent.tagName;
      }
    }
    return null;
  }), 'The shadow fits inside the viewport and overflow clipping edges').toBeNull();
}

for (const theme of ['dark', 'light'] as const) {
  const verifyLift = (surface: Locator) => expectLifted(surface, theme);
  test(`canvas floating surfaces use the Helpra lift in ${theme}`, async ({ design, page }, info) => {
    await setCanvasPreferences(page, theme, 'ru');
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await design.client.operation('design_set_artboard_approval', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
      artboardIds: approvalIds, status: 'pending_approval',
    }, z.object({ reviewSequence: z.number() }));
    await createComment(design);
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
    await expect(frame.locator('iframe')).toBeVisible();
    const breadcrumb = page.getByTestId('canvas-breadcrumb');
    const navToggle = breadcrumb.getByRole('button');
    const zoom = page.locator('.zoom-control');
    const tools = page.locator('.editor-tools');
    const review = page.locator('.approvals-panel');
    const discussions = page.getByTestId('discussions-panel');
    const nav = page.getByTestId('canvas-nav-panel');
    const toggleReview = page.locator('.header-approvals-btn');
    const toggleDiscussions = page.locator('.comment-list-toggle');
    const toggleProperties = zoom.locator('.zoom-properties-toggle');
    const play = zoom.locator(':scope > button').first();

    await expect(review).toBeHidden();
    await expect(discussions).toBeHidden();
    await expect(nav).toBeHidden();
    await page.getByTestId('toggle-dot-grid').hover();
    await verifyLift(page.getByRole('tooltip'));
    await verifyLift(breadcrumb);
    await verifyLift(zoom);
    await verifyLift(tools);
    await verifyLift(page.locator('.header-comment-control'));
    await expect(tools.locator('.divider').first()).toHaveCSS('width', '1px');

    await navToggle.focus();
    await expect(navToggle).toHaveCSS('outline-width', '1px');
    await verifyLift(breadcrumb);
    const zoomTrigger = zoom.locator('.zoom-readout > button');
    await zoomTrigger.hover();
    await verifyLift(zoom);
    await page.mouse.down();
    await verifyLift(zoom);
    await page.mouse.up();
    const zoomMenu = page.locator('.zoom-menu:popover-open');
    await verifyLift(zoomMenu);
    await zoomMenu.getByRole('button', { name: 'По экрану', exact: true }).click();

    await toggleReview.click();
    await expect(page.getByTestId('header-approvals-count')).toHaveText(String(approvalIds.length));
    const approvalRow = review.locator(`[data-approval-item="${artboardId}"]`);
    await expect(approvalRow).toBeVisible();
    await verifyLift(review);
    await verifyLift(zoom);
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: info.outputPath(`canvas-shadows-${theme}.png`), animations: 'disabled' });
    await approvalRow.hover();
    await approvalRow.locator('.approval-quick-btn.rework').click();
    await verifyLift(page.getByTestId('approval-quick-rework-popover'));
    await page.keyboard.press('Escape');
    await toggleReview.click();
    await expect(review).toBeHidden();

    await navToggle.click();
    await toggleDiscussions.click();
    await verifyLift(nav);
    await verifyLift(discussions);
    await verifyLift(zoom);
    await verifyLift(tools);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: info.outputPath(`canvas-nav-discussions-${theme}.png`), animations: 'disabled' });
    await discussions.locator('.discussion-row-body').first().click();
    await verifyLift(page.locator('.canvas-thread-popup'));
    await page.keyboard.press('Escape');

    await nav.locator('.canvas-nav-switch').click();
    await verifyLift(page.locator('.canvas-nav-menu:popover-open'));
    await page.keyboard.press('Escape');
    const closeNav = nav.getByRole('button', { name: 'Скрыть навигацию', exact: true });
    await closeNav.focus();
    await expect(closeNav).toHaveCSS('outline-width', '1px');
    await verifyLift(nav);
    await closeNav.click();
    await expect(nav).toBeHidden();
    await toggleDiscussions.click();
    await expect(discussions).toBeHidden();

    await toggleProperties.click();
    const properties = page.locator('.minimal-inspector');
    await verifyLift(properties);
    const background = properties.getByRole('combobox', { name: 'Источник фона', exact: true });
    await background.press('ArrowDown');
    const backgroundOptions = page.getByRole('listbox', { name: 'Источник фона', exact: true });
    await verifyLift(backgroundOptions);
    await background.press('ArrowDown');
    await expect(background).toHaveAttribute('aria-activedescendant', /.+/);
    await page.keyboard.press('Escape');
    await expect(backgroundOptions).toBeHidden();
    await expect(background).toBeFocused();
    await toggleProperties.click();
    await expect(properties).toBeHidden();
    await frame.locator('.artboard-approval-chip').press('Enter');
    await verifyLift(page.locator('.inline-approval-popover'));
    await page.keyboard.press('Escape');
    await frame.getByRole('button', { name: 'Экспорт макета', exact: true }).press('Enter');
    await verifyLift(page.getByTestId('frame-export-menu'));
    await page.keyboard.press('Escape');

    await page.getByTestId('tool-pencil').click();
    await verifyLift(page.getByTestId('pencil-controls'));
    await page.getByTestId('pencil-cancel').click();

    await play.click();
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    await expect(tools).toBeHidden();
    await verifyLift(zoom);
    await play.click();

    await page.setViewportSize({ width: 390, height: 640 });
    await verifyLift(breadcrumb);
    await verifyLift(zoom);
    await verifyLift(tools);
    await navToggle.click();
    await toggleDiscussions.click();
    await verifyLift(nav);
    await verifyLift(discussions);
    await toggleReview.click();
    await verifyLift(review);
  });

  test(`annotation actions and canvas notices keep their lift at the edge in ${theme}`, async ({ page, design }) => {
    await setCanvasPreferences(page, theme, 'ru');
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    const workspace = page.locator('.workspace');
    await expect(workspace).not.toHaveAttribute('data-canvas-opening');
    const annotation = page.locator('.canvas-annotation.editing');
    const actions = annotation.locator('.annotation-object-actions');
    const text = 'Текст у нижнего края';
    await placeTextAnnotation(page, 978);
    const placed = page.locator('.canvas-annotation[data-annotation-id]');
    for (const [action, savedText] of [
      ['Отменить редактирование', 'Текст'],
      ['Сохранить текст', text],
    ] as const) {
      const input = annotation.getByRole('textbox', { name: 'Редактировать текст', exact: true });
      await expect(input).toBeFocused();
      await input.fill(text);
      await verifyLift(actions);
      const [panel, anchor] = await Promise.all([actions.boundingBox(), annotation.boundingBox()]);
      if (!panel || !anchor) throw new Error('Missing annotation or panel bounds');
      expect(panel.y + panel.height).toBeLessThan(anchor.y);
      // Both targets must receive a real click. A keyboard shortcut would bypass a clip.
      await actions.getByRole('button', { name: action, exact: true }).click();
      await expect(annotation).toHaveCount(0);
      await expect(placed.locator('.annotation-content')).toHaveText(savedText);
      if (savedText !== text) await placed.getByRole('button', { name: 'Изменить текст', exact: true }).click();
    }
    await selectPage(page, 2);
    await page.keyboard.press('Delete');
    const deletion = page.locator('.group-deletion-notice');
    await verifyLift(deletion);
    await deletion.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(page.locator('article.artboard')).toHaveCount(2);
    await expect(deletion).toBeHidden();

    const endpoint = '**/api/operations/design_create_comment';
    let releaseFailure = () => {};
    const held = new Promise<void>(resolve => { releaseFailure = resolve; });
    const commentMode = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
    const play = page.getByRole('button', { name: 'Просмотр', exact: true });
    await commentMode.click();
    await page.locator(`article[data-artboard-id="${artboardId}"]`).frameLocator('iframe')
      .getByRole('button', { name: 'Start your workspace', exact: true }).click();
    const composer = page.locator('.canvas-comment-composer');
    const textbox = composer.getByRole('textbox', { name: 'Текст комментария', exact: true });
    await textbox.fill('Неотправленный комментарий');
    await page.route(endpoint, async route => {
      await held;
      await route.fulfill({ json: { ok: false, error: { code: 'invalid_input', message: 'Сохранение отклонено' } } });
    }, { times: 1 });
    try {
      const submitted = page.waitForRequest(endpoint);
      await composer.getByRole('button', { name: 'Добавить комментарий', exact: true }).click();
      await submitted;
      await play.click();
      await expect(page.locator('.canvas-comment-layer')).toHaveCount(0);
    } finally {
      releaseFailure();
    }
    await play.click();
    const failure = page.locator('.comment-save-error');
    await verifyLift(failure);
    await commentMode.click();
    await failure.getByRole('button', { name: 'Вернуть в черновик', exact: true }).click();
    await expect(textbox).toHaveValue('Неотправленный комментарий');
  });

  test(`annotation actions stay on the canvas and keep the draft through pan in ${theme}`, async ({ page, design }) => {
    await setCanvasPreferences(page, theme, 'ru');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    const workspace = page.locator('.workspace');
    await expect(workspace).not.toHaveAttribute('data-canvas-opening');
    const draft = await placeTextAnnotation(page, 921);
    const text = 'Черновик после перемещения холста';
    await draft.fill(text);
    const annotation = page.locator('.canvas-annotation.editing');
    const actions = annotation.locator('.annotation-object-actions');
    await verifyLift(actions);
    const partialPan = await annotation.evaluate(element => {
      const anchor = element.getBoundingClientRect();
      const canvas = element.closest('.workspace')?.getBoundingClientRect();
      if (!canvas) throw new Error('Missing canvas bounds');
      return Math.round(anchor.top + anchor.height / 2 - canvas.top);
    });

    await page.mouse.move(20, 800);
    await page.mouse.wheel(0, partialPan);
    await expect.poll(() => annotation.evaluate(element => {
      const anchor = element.getBoundingClientRect();
      const canvas = element.closest('.workspace')?.getBoundingClientRect();
      return canvas && anchor.top < canvas.top && anchor.bottom > canvas.top;
    })).toBe(true);
    await expect(actions).toBeVisible();
    await expect.poll(() => actions.evaluate(element => {
      const panel = element.getBoundingClientRect();
      const canvas = element.closest('.workspace')?.getBoundingClientRect();
      return canvas && panel.top >= canvas.top && panel.bottom <= canvas.bottom &&
        panel.left >= canvas.left && panel.right <= canvas.right;
    })).toBe(true);

    await page.mouse.wheel(0, 1150 - partialPan);
    await expect.poll(() => annotation.evaluate(element => {
      const canvas = element.closest('.workspace')?.getBoundingClientRect();
      return canvas && element.getBoundingClientRect().bottom < canvas.top;
    })).toBe(true);
    await expect(actions).toBeHidden();
    await expect(actions).toHaveAttribute('inert', '');
    await expect(actions).toHaveCSS('visibility', 'hidden');
    await expect(actions).toHaveCSS('pointer-events', 'none');
    expect(await actions.evaluate(element => element.matches(':popover-open'))).toBe(true);
    await expect(actions.getByRole('button')).toHaveCount(0);
    expect(await actions.evaluate(element => {
      element.querySelector('button')?.focus();
      return element.contains(document.activeElement);
    })).toBe(false);
    const project = page.getByRole('button', { name: 'Helpra Studio', exact: true });
    const name = await project.boundingBox();
    if (!name) throw new Error('Missing project name bounds');
    await page.mouse.click(name.x + name.width / 2, name.y + name.height / 2);
    const rename = page.locator('.project-switch').getByRole('textbox');
    await expect(rename).toBeFocused();
    await expect(rename).toHaveValue('Helpra Studio');
    await rename.press('Escape');

    await page.mouse.move(20, 800);
    await page.mouse.wheel(0, -1150);
    await expect(actions).toBeVisible();
    await expect(draft).toHaveValue(text);
    await actions.getByRole('button', { name: 'Сохранить текст', exact: true }).click();
    await expect(page.locator('.canvas-annotation .annotation-content')).toHaveText(text);
  });

  test(`panning an annotation under the open project menu keeps clicks on the menu in ${theme}`, async ({ page, design }) => {
    await setCanvasPreferences(page, theme, 'ru');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    const workspace = page.locator('.workspace');
    await expect(workspace).not.toHaveAttribute('data-canvas-opening');
    const draft = await placeTextAnnotation(page, 921);
    const readAnnotations = () => design.client.operation('design_list_annotations', {
      workingCopyId: design.workingCopyId, pageId: 'page-landing',
    }, annotationListResultSchema);
    const persisted = await readAnnotations();
    expect(persisted.annotations).toMatchObject([{ text: 'Текст' }]);
    const text = 'Черновик под меню проекта';
    await draft.fill(text);
    const annotation = page.locator('.canvas-annotation.editing');
    const actions = annotation.locator('.annotation-object-actions');
    const save = actions.getByRole('button', { name: 'Сохранить текст', exact: true });
    const start = await centerOf(save);
    const anchorTop = () => annotation.evaluate(element => element.getBoundingClientRect().top);

    await page.locator('.project-menu-toggle').click();
    const menu = page.locator('.project-menu:popover-open');
    const target = menu.getByRole('button', { name: 'Administration', exact: true });
    await expect(target).toBeVisible();
    const point = await centerOf(target);
    await page.mouse.move(25, 795);
    await page.mouse.wheel(0, 1150);
    await expect(actions).toBeHidden();
    await expect(menu).toBeVisible();

    await page.mouse.wheel(start.x - point.x, (await anchorTop()) - point.y);
    await expect.poll(anchorTop).toBeCloseTo(point.y, 0);
    await expect(actions).toBeVisible();
    const returned = await centerOf(save);
    await page.mouse.wheel(returned.x - point.x, returned.y - point.y);
    await expect.poll(() => save.evaluate((element, { x, y }) => {
      const rect = element.getBoundingClientRect();
      return x > rect.left && x < rect.right && y > rect.top && y < rect.bottom;
    }, point)).toBe(true);
    await expect(draft).toHaveValue(text);
    expect(await target.evaluate((element, { x, y }) =>
      element.contains(document.elementFromPoint(x, y)), point)).toBe(true);

    await page.mouse.click(point.x, point.y);
    await expect(workspace).toHaveAttribute('data-canvas-id', 'canvas-admin');
    await expect(menu).toBeHidden();
    expect(await readAnnotations()).toEqual(persisted);
  });

  test(`Escape clears a selected annotation and exits comment placement in ${theme}`, async ({ page, design }) => {
    await setCanvasPreferences(page, theme, 'ru');
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    await placeTextAnnotation(page, 921);
    await page.getByRole('button', { name: 'Сохранить текст', exact: true }).click();
    const annotation = page.locator('.canvas-annotation');
    const actions = annotation.locator('.annotation-object-actions');
    await expect(annotation).toHaveClass(/\bselected\b/);
    await expect(actions).toBeVisible();
    await page.locator('.zoom-readout > button').click();
    const zoomMenu = page.locator('.zoom-menu');
    await expect(zoomMenu).toBeVisible();
    await zoomMenu.getByRole('button', { name: 'По экрану', exact: true }).press('Escape');
    await expect(zoomMenu).toBeHidden();
    await expect(actions).toBeVisible();
    await annotation.focus();
    await page.keyboard.press('Escape');
    await expect(annotation).not.toHaveClass(/\bselected\b/);
    await expect(actions).toBeHidden();

    await annotation.click();
    await expect(annotation).toHaveClass(/\bselected\b/);
    const commentMode = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
    await commentMode.click();
    await expect(commentMode).toHaveAttribute('aria-pressed', 'true');
    await expect(annotation).toHaveClass(/\bselected\b/);
    await page.keyboard.press('Escape');
    await expect(commentMode).toHaveAttribute('aria-pressed', 'false');
  });

  test(`fullscreen paper and preview transitions keep their lift in ${theme}`, async ({ page, design }) => {
    const { workingCopyId, contentRevision } = design;
    const appearance = await design.client.operation('design_set_artboard_appearance', {
      workingCopyId, expectedRevision: contentRevision, artboardId, theme,
    }, applySchema);
    await design.client.operation('design_set_screen_transitions', {
      workingCopyId, expectedRevision: appearance.contentRevision,
      artboardId, nodeId: 'hero-primary-control', targetArtboardId: 'artboard-app-desktop',
    }, applySchema);
    await setCanvasPreferences(page, theme, 'ru');
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${artboardId}`);
    const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
    const preview = frame.frameLocator('iframe');
    const start = preview.getByRole('button', { name: 'Start your workspace', exact: true });
    await expect(start).toBeVisible();
    await frame.getByRole('button', { name: 'Открыть макет в просмотре', exact: true }).press('Enter');
    const fullscreen = page.getByTestId('fullscreen-play-overlay');
    const paper = fullscreen.locator('.fullscreen-play-frame:not([inert]) .fullscreen-play-paper');
    await verifyLift(paper);
    const close = fullscreen.getByRole('button', { name: 'Закрыть полноэкранный просмотр', exact: true });
    await close.hover();
    const headerTooltip = fullscreen.getByRole('tooltip');
    await expect(headerTooltip).toHaveText('Закрыть полноэкранный просмотр');
    await verifyLift(headerTooltip);
    await page.setViewportSize({ width: 390, height: 168 });
    await expect(paper).toHaveCSS('height', '112px');
    await verifyLift(paper);

    await page.keyboard.press('Escape');
    await expect(fullscreen).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('.zoom-control > button').first().click();
    await start.hover();
    const tooltip = preview.locator('[data-helpra-transition-tooltip]:popover-open');
    await expect(tooltip).toHaveAttribute('data-theme', theme);
    await verifyLift(tooltip);
    await start.click();
    const back = page.getByTestId('transition-back-pill');
    await verifyLift(back);
    await back.getByRole('button', { name: /Назад: landing desktop/ }).focus();
    await verifyLift(back);
  });
}
