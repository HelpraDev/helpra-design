import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { positionCommentPopup } from '../../src/ui/commentGeometry.js';
import { commentPopupMargin, commentPopupTop } from '../../src/ui/commentPopupDrag.js';
import { commentTargetPoint, pickCommentTarget } from '../ui/comment-target.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { canvasUrl, desktopBoard, openComment, openPencilComposer, saveComment, saveCommentLocally } from './agent-delivery-steps.js';
import { expect } from './fixture.js';
import { test } from './comment-browser-test.js';
import { applySchema } from './schemas.js';
import { dragCommentPopup as drag, commentPopupHandle as handle, moveCommentPopupLeft as dragLeft, popupBounds as bounds, pressCommentPopupHandle } from './comment-popup-drag-steps.js';

const popup = (page: Page) => page.locator('.canvas-thread-popup');
const close = (card: Locator) => card.getByRole('button', { name: 'Закрыть комментарий', exact: true });
const pin = (page: Page, id: string) => page.locator(`.comment-pin[data-thread-id="${id}"]`);
const tool = (page: Page) => page.getByRole('button', { name: 'Оставить комментарий', exact: true });

async function atDefault(card: Locator, original?: { x: number; y: number }) {
  await expect(card).toHaveCSS('translate', 'none');
  if (!original) return;
  await expect.poll(async () => (await bounds(card)).x).toBeCloseTo(original.x, 0);
  await expect.poll(async () => (await bounds(card)).y).toBeCloseTo(original.y, 0);
}

async function positionFromPin(card: Locator, marker: Locator) {
  const [cardBox, pinBox] = await Promise.all([bounds(card), bounds(marker)]);
  return { x: cardBox.x - pinBox.x, y: cardBox.y - pinBox.y };
}

async function atPinDefault(card: Locator, marker: Locator, original: { x: number; y: number }) {
  await atDefault(card);
  // Reopening a discussion can recenter the canvas. Measure from the current pin.
  await expect.poll(async () => {
    const position = await positionFromPin(card, marker);
    return Math.hypot(position.x - original.x, position.y - original.y);
  }).toBeLessThanOrEqual(1);
}

async function atCanvasPinDefault(card: Locator, marker: Locator) {
  await atDefault(card);
  const viewport = await card.page().evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const topClearance = commentPopupTop - commentPopupMargin;
  await expect.poll(async () => {
    const box = await bounds(card);
    const { x, y } = await bounds(marker);
    const anchored = positionCommentPopup({ x: x + 6, y: y + 26 - topClearance },
      { width: viewport.width, height: viewport.height - topClearance - commentPopupMargin }, box);
    return Math.hypot(box.x - anchored.x, box.y - anchored.y - topClearance);
  }).toBeLessThanOrEqual(1);
}

async function moveLeft(card: Locator) {
  expect(await dragLeft(card)).toBeCloseTo(-104, 0);
}

async function clickPreviewAfterDrag(page: Page, point: { x: number; y: number }) {
  await page.mouse.move(point.x, point.y);
  // Wait for Chromium to publish the iframe's hit-test region after pointer capture.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect.poll(() => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, point)).toBe('IFRAME');
  await page.mouse.click(point.x, point.y);
}

async function expectCloseHit(button: Locator) {
  await expect(button).toBeInViewport({ ratio: 1 });
  await expect.poll(() => button.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
}

async function viewportContains(card: Locator, width: number, height: number) {
  await expect.poll(async () => {
    const box = await bounds(card);
    return box.x >= 15 && box.y >= 71 && box.x + box.width <= width - 15 && box.y + box.height <= height - 15;
  }).toBe(true);
}

async function storage(page: Page) {
  return page.evaluate(() => [Object.entries(localStorage).sort(), Object.entries(sessionStorage).sort()]);
}

for (const theme of ['dark', 'light'] as const) {
  test(`drags point comments and threads in ${theme}, carries the offset once and resets on dismissal`, async ({ page, design }) => {
    await page.addInitScript(theme => localStorage.setItem('helpra-design-ui-theme', theme), theme);
    await page.goto(canvasUrl(design));
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    const composer = await openComment(page);
    const message = composer.getByRole('textbox');
    await expect(message).toBeFocused();
    await message.fill('Drag the comment without changing its anchor');
    await expectCompactPopup(composer, theme, 'lift');
    await expect(handle(composer)).toHaveCSS('cursor', 'grab');
    const canvas = page.locator('.canvas-space');
    const camera = await canvas.evaluate(element => getComputedStyle(element).transform);
    const original = await bounds(composer);
    const savedStorage = await storage(page);
    await drag(composer, (x, y) => ({ x: x - 104, y }), async () => {
      await expect(handle(composer)).toHaveCSS('cursor', 'grabbing');
      await expect(page.locator('html')).toHaveCSS('user-select', 'none');
    });
    const moved = await bounds(composer);
    expect(moved.x).toBeCloseTo(original.x - 104, 0);
    expect(moved.y).toBeCloseTo(original.y, 0);
    expect(await storage(page)).toEqual(savedStorage);
    await expect(handle(composer)).toHaveCSS('cursor', 'grab');
    await expect(page.locator('html')).not.toHaveCSS('user-select', 'none');
    await expect(message).toBeFocused();
    await expect(canvas).toHaveCSS('transform', camera);
    await expect(page.locator('.region-rect')).toHaveCount(0);

    const id = await saveComment(page, composer, 'Drag the comment without changing its anchor');
    const thread = popup(page);
    await expect(thread).toHaveAttribute('data-thread-id', id);
    await expect(thread).toHaveCSS('translate', '-104px');
    await expectCompactPopup(thread, theme, 'lift');
    const shifted = await bounds(thread);
    const baseline = { x: shifted.x + 104, y: shifted.y };
    await close(thread).click();
    await expect(thread).toHaveCount(0);
    await pin(page, id).click();
    await atDefault(thread, baseline);

    await moveLeft(thread);
    const context = thread.getByRole('button', { name: 'Контекст и проверка', exact: true });
    await context.click();
    await expect(context).toHaveAttribute('aria-expanded', 'true');
    await context.click();
    await expect(context).toHaveAttribute('aria-expanded', 'false');
    await thread.getByRole('textbox').press('Escape');
    await expect(thread).toHaveCount(0);
    await expect(tool(page)).toHaveAttribute('aria-pressed', 'true');
    await pin(page, id).click();
    await atDefault(thread, baseline);

    await moveLeft(thread);
    const workspace = await bounds(page.locator('.workspace'));
    await page.mouse.click(workspace.x + 6, workspace.y + 6);
    await expect(thread).toHaveCount(0);
    await pin(page, id).click();
    await atDefault(thread, baseline);

    const other = await openComment(page, 'Explore the product');
    await atDefault(other);
    const otherId = await saveComment(page, other, 'Second discussion');
    await expect(thread).toHaveAttribute('data-thread-id', otherId);
    const otherPin = pin(page, otherId);
    const otherBaseline = await positionFromPin(thread, otherPin);
    await moveLeft(thread);
    await pin(page, id).click();
    await expect(thread).toHaveAttribute('data-thread-id', id);
    await atDefault(thread, baseline);
    const discussions = page.getByRole('button', { name: 'Все комментарии', exact: true });
    await discussions.click();
    await page.getByTestId('discussions-panel').locator(`[data-thread-id="${otherId}"] .discussion-row-body`).click();
    await expect(thread).toHaveAttribute('data-thread-id', otherId);
    await discussions.click();
    await atPinDefault(thread, otherPin, otherBaseline);
  });
}

test('a point popup stays inside all four edges when dragged, resized, expanded or moved with the camera', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const composer = await openComment(page);
  const { width, height } = await page.locator('html').evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await drag(composer, () => ({ x: 1, y: 1 }));
  const topLeft = await bounds(composer);
  expect(topLeft.x).toBeCloseTo(16, 0);
  expect(topLeft.y).toBeCloseTo(72, 0);
  await drag(composer, () => ({ x: width - 1, y: height - 1 }));
  const bottomRight = await bounds(composer);
  expect(bottomRight.x + bottomRight.width).toBeCloseTo(width - 16, 0);
  expect(bottomRight.y + bottomRight.height).toBeCloseTo(height - 16, 0);

  const settings = composer.getByRole('button', { name: 'Новый комментарий', exact: true });
  await settings.click();
  await expect(settings).toHaveAttribute('aria-expanded', 'true');
  const scope = composer.locator('.scope-editor [aria-haspopup="listbox"]');
  await scope.click();
  const options = page.getByRole('listbox');
  await expect(options).toBeVisible();
  await expect(options).toHaveCSS('position', 'fixed');
  await dragLeft(composer);
  await expect(options).toHaveCount(0);
  await viewportContains(composer, width, height);

  await page.setViewportSize({ width: 840, height: 600 });
  await viewportContains(composer, 840, 600);
  const canvas = page.locator('.canvas-space');
  const original = await canvas.evaluate(el => getComputedStyle(el).transform);
  const workspace = page.locator('.workspace');
  await workspace.dispatchEvent('wheel', { deltaX: 80, deltaY: 50, clientX: 200, clientY: 240 });
  await workspace.dispatchEvent('wheel', { ctrlKey: true, deltaY: -300, clientX: 200, clientY: 240 });
  await expect(canvas).not.toHaveCSS('transform', original);
  await viewportContains(composer, 840, 600);
  await close(composer).click();
  await expect(composer).toHaveCount(0);
});

test('region and drawing drafts can move, cancel and reopen at their initial positions', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const target = page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace' });
  await expect(target).toBeVisible();
  await tool(page).click();
  const selectArea = async () => {
    const start = await commentTargetPoint(target);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x - 52, start.y - 34, { steps: 5 });
    await page.mouse.up();
  };
  await selectArea();
  const region = page.locator('.canvas-comment-composer');
  const overlay = page.locator('.comment-area-outline');
  await expect(overlay).toBeVisible();
  const outline = await bounds(overlay);
  const originalRegion = await bounds(region);
  await moveLeft(region);
  expect(await bounds(overlay)).toEqual(outline);
  await close(region).click();
  await expect(region).toHaveCount(0);
  await selectArea();
  await expect(overlay).toBeVisible();
  await atDefault(region, originalRegion);
  await close(region).click();

  const drawing = await openPencilComposer(page);
  const drawingText = drawing.getByRole('textbox');
  await expect(drawingText).toBeFocused();
  const snapshot = drawing.getByAltText('drawing.png');
  const retrySnapshot = drawing.getByRole('button', { name: 'Повторить снимок', exact: true });
  await expect(snapshot.or(retrySnapshot)).toBeVisible();
  if (await retrySnapshot.isVisible()) await retrySnapshot.click();
  await expect(snapshot).toBeVisible();
  await drawingText.fill('Remember the draft while moving the drawing comment');
  const originalDrawing = await bounds(drawing);
  await moveLeft(drawing);
  await expect(drawingText).toHaveValue('Remember the draft while moving the drawing comment');
  await drawingText.press('Escape');
  await expect(drawing).toHaveCount(0);
  await page.getByTestId('pencil-confirm').click();
  await expect(snapshot).toBeVisible();
  await atDefault(drawing, originalDrawing);

  await moveLeft(drawing);
  const draggedDrawing = await bounds(drawing);
  const save = page.waitForResponse('**/api/operations/design_create_comment');
  await saveCommentLocally(page, drawing);
  expect((await save).ok()).toBe(true);
  await expect(popup(page)).toBeVisible();
  const shiftedThread = await bounds(popup(page));
  expect(shiftedThread.x).toBeCloseTo(draggedDrawing.x, 0);
  await expect.poll(async () => {
    const { y, height } = await bounds(popup(page));
    return y + height;
  }).toBeLessThanOrEqual(draggedDrawing.y + draggedDrawing.height + 1);
  await close(popup(page)).click();
  await expect(popup(page)).toHaveCount(0);
  const marker = page.locator('.comment-pin');
  await marker.click();
  await expect(popup(page)).toBeVisible();
  await atCanvasPinDefault(popup(page), marker);
});

test('an unsent point draft resets after background deselection, dismissal and a new placement', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  const composer = await openComment(page);
  const textbox = composer.getByRole('textbox');
  await textbox.fill('Unsent text belongs to the selected point');
  const original = await bounds(composer);
  const preview = page.frameLocator(`article[data-artboard-id="${desktopBoard}"] iframe`);
  const place = async (name: string) => {
    if (await tool(page).getAttribute('aria-pressed') !== 'true') await tool(page).click();
    await pickCommentTarget(page, preview.getByRole('button', { name, exact: true }));
    await expect(composer).toBeVisible();
  };
  await moveLeft(composer);
  const workspace = await bounds(page.locator('.workspace'));
  await page.mouse.click(workspace.x + 6, workspace.y + 6);
  await expect(textbox).toHaveValue('Unsent text belongs to the selected point');
  await atDefault(composer, original);

  await moveLeft(composer);
  await close(composer).click();
  await expect(composer).toHaveCount(0);
  await place('Start your workspace');
  await atDefault(composer, original);

  await drag(composer, (x, y) => ({ x: x - 104, y }), async () => {
    await expect(handle(composer)).toHaveCSS('cursor', 'grabbing');
    expect((await bounds(composer)).x).toBeCloseTo(original.x - 104, 0);
    await textbox.press('Escape');
    await expect(composer).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveCSS('user-select', 'none');
  });
  await place('Start your workspace');
  await atDefault(composer, original);
  await expect(textbox).toHaveValue('');
  await moveLeft(composer);
  await close(composer).click();
  await expect(composer).toHaveCount(0);
  await place('Explore the product');
  await atDefault(composer);
  await expect(textbox).toHaveValue('');
  for (const cancellation of ['pointercancel', 'blur'] as const) {
    await drag(composer, (x, y) => ({ x: x - 20, y: y + 20 }), async () => {
      await expect(handle(composer)).toHaveCSS('cursor', 'grabbing');
      if (cancellation === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      else await handle(composer).dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' });
      await expect(handle(composer)).toHaveCSS('cursor', 'grab');
      await expect(page.locator('html')).not.toHaveCSS('user-select', 'none');
    });
    await expect(composer).toBeVisible();
  }
});

test('Hand keeps the open discussion displaced and changing page resets it', async ({ page, design }) => {
  await design.client.operation('design_mutate_topology', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
    kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Second review page', order: 1 },
  }, applySchema);
  await page.goto(canvasUrl(design));
  const navigation = page.getByRole('button', { name: 'Холст и страница', exact: true });
  const pages = page.getByTestId('canvas-nav-panel');
  const selectPage = async (name: string) => {
    if (await navigation.getAttribute('aria-expanded') !== 'true') await navigation.click();
    await pages.getByRole('button', { name, exact: true }).click();
    await expect(navigation).toContainText(name);
    if (await navigation.getAttribute('aria-expanded') === 'true') await navigation.click();
  };
  await selectPage('Overview');
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  const composer = await openComment(page);
  const id = await saveComment(page, composer, 'Keep the discussion position until navigation');
  const thread = popup(page);
  await expect(thread).toHaveAttribute('data-thread-id', id);
  const marker = pin(page, id);
  await expect(marker).toBeVisible();
  await moveLeft(thread);
  const displaced = await bounds(thread);
  const hand = page.getByRole('toolbar', { name: 'Инструменты редактора' }).getByRole('button', { name: 'Перемещение', exact: true });
  for (const pressed of ['true', 'false']) {
    await hand.click();
    await expect(hand).toHaveAttribute('aria-pressed', pressed);
    await expect(thread).toHaveAttribute('data-thread-id', id);
    await expect.poll(async () => (await bounds(thread)).x).toBeCloseTo(displaced.x, 0);
    await expect.poll(async () => (await bounds(thread)).y).toBeCloseTo(displaced.y, 0);
  }

  await selectPage('Second review page');
  await expect(thread).toHaveCount(0);
  await selectPage('Overview');
  if (await tool(page).getAttribute('aria-pressed') !== 'true') await tool(page).click();
  await marker.click();
  await expect(thread).toHaveAttribute('data-thread-id', id);
  await atCanvasPinDefault(thread, marker);
});

test('the drawing composer stays above zoom controls and scrolls below the header in a short window', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const drawing = await openPencilComposer(page);
  const snapshot = drawing.getByAltText('drawing.png');
  await expect(snapshot).toBeVisible();
  const cancel = drawing.getByRole('button', { name: 'Отмена', exact: true });
  await page.setViewportSize({ width: 480, height: 600 });
  const original = await bounds(drawing);
  await drag(drawing, () => ({ x: 479, y: 1 }));
  const moved = await bounds(drawing);
  expect(moved.x - original.x).toBeGreaterThan(20);
  expect(original.y - moved.y).toBeGreaterThan(20);
  await viewportContains(drawing, 480, 600);
  await expectCloseHit(cancel);
  await cancel.click();
  await expect(drawing).toHaveCount(0);
  await page.getByTestId('pencil-confirm').click();
  await atDefault(drawing, original);

  await page.setViewportSize({ width: 480, height: 180 });
  await expect.poll(async () => {
    const [card, header, toolbar] = await Promise.all([
      bounds(drawing), bounds(page.locator('.app-header')), bounds(page.locator('.editor-toolbar')),
    ]);
    return Math.min(card.x - 16, 464 - (card.x + card.width),
      card.y - (header.y + header.height), toolbar.y - (card.y + card.height) - 12);
  }).toBeGreaterThanOrEqual(-0.5);
  await expectCloseHit(cancel);
  const form = drawing.locator('form');
  await expect.poll(() => form.evaluate(el => el.clientHeight)).toBeGreaterThan(20);
  await form.evaluate(el => { el.scrollTop = 0; });
  await form.hover();
  await page.mouse.wheel(0, 120);
  await expect.poll(() => form.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expectCloseHit(cancel);
  await cancel.click();
  await expect(drawing).toHaveCount(0);
});

test('a real click inside the preview closes a displaced drawing composer', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  const drawing = await openPencilComposer(page);
  const textbox = drawing.getByRole('textbox');
  await textbox.fill('Keep this drawing draft');
  const snapshot = drawing.getByAltText('drawing.png');
  await expect(snapshot).toBeVisible();
  const original = await bounds(drawing);
  await moveLeft(drawing);
  await expect(drawing).toBeVisible();

  const signIn = page.frameLocator(`article[data-artboard-id="${desktopBoard}"] iframe`).getByRole('button', { name: 'Sign in', exact: true });
  await signIn.evaluate(button => {
    window.addEventListener('click', event => {
      if (event.isTrusted && event.composedPath().includes(button)) button.setAttribute('data-comment-test-button-click', '');
    }, { once: true, capture: true });
  });
  await signIn.click();
  await expect(signIn).toHaveAttribute('data-comment-test-button-click', '');
  await expect(drawing).toHaveCount(0);
  await page.getByTestId('pencil-confirm').click();
  await atDefault(drawing, original);
  await expect(textbox).toHaveValue('Keep this drawing draft');
});

test('a click on the preview body dismisses a moved drawing composer and keeps the sketch', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  const drawing = await openPencilComposer(page);
  const textbox = drawing.getByRole('textbox');
  await textbox.fill('Keep the sketch after clicking the page background');
  await expect(drawing.getByAltText('drawing.png')).toBeVisible();
  const original = await bounds(drawing);
  await moveLeft(drawing);

  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"] iframe`);
  const body = preview.contentFrame().locator('body');
  const hit = await body.evaluate(body => {
    // The desktop fixture leaves a gutter beside the centered main content.
    const x = 24, y = 104;
    if (document.elementFromPoint(x, y) !== body) throw new Error('The preview body is obscured');
    window.addEventListener('click', event => {
      if (event.isTrusted && event.target === body) body.dataset.commentTestBodyClick = '';
    }, { once: true, capture: true });
    return { x: x / innerWidth, y: y / innerHeight };
  });
  const frame = await bounds(preview);
  const point = { x: frame.x + hit.x * frame.width, y: frame.y + hit.y * frame.height };
  await clickPreviewAfterDrag(page, point);
  await expect(body).toHaveAttribute('data-comment-test-body-click', '');
  await expect(drawing).toHaveCount(0);

  await page.getByTestId('pencil-confirm').click();
  await atDefault(drawing, original);
  await expect(textbox).toHaveValue('Keep the sketch after clicking the page background');
  await expect(drawing.getByAltText('drawing.png')).toBeVisible();
  await expect(drawing.locator('.drawing-composer-meta')).toHaveText('1 штрих');
});

test('a preview transition closes a moved drawing composer before the destination opens', async ({ page, design }) => {
  const destination = 'artboard-app-desktop';
  await design.client.operation('design_set_screen_transitions', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    artboardId: desktopBoard, nodeId: 'hero-primary-control', targetArtboardId: destination,
  }, applySchema);
  await page.goto(canvasUrl(design));
  const drawing = await openPencilComposer(page);
  const textbox = drawing.getByRole('textbox');
  await textbox.fill('Keep the source drawing when following a transition');
  await expect(drawing.getByAltText('drawing.png')).toBeVisible();
  const original = await bounds(drawing);
  await moveLeft(drawing);

  const source = page.frameLocator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"] iframe`);
  const point = await commentTargetPoint(source.getByRole('button', { name: 'Start your workspace', exact: true }));
  await clickPreviewAfterDrag(page, point);
  await expect(page.locator(`article[data-artboard-id="${destination}"]`)).toHaveClass(/\bactive\b/);
  await expect(drawing).toHaveCount(0);

  await page.getByTestId('transition-back-pill').getByRole('button', { name: /Назад: landing desktop/ }).click();
  await expect(page.locator(`article[data-artboard-id="${desktopBoard}"]`)).toHaveClass(/\bactive\b/);
  await page.getByTestId('pencil-confirm').click();
  await atDefault(drawing, original);
  await expect(textbox).toHaveValue('Keep the source drawing when following a transition');
});

test('a single fast drag into the preview releases capture and restores iframe hit testing', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const drawing = await openPencilComposer(page);
  await expect(drawing.getByAltText('drawing.png')).toBeVisible();
  const preview = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"] iframe`);
  // Expose preview pixels past the popup's clamp margin so release lands outside the card.
  const target = await commentTargetPoint(preview.contentFrame().getByRole('button', { name: 'Sign in', exact: true }));
  await page.mouse.move(target.x, target.y);
  await page.mouse.wheel((await bounds(preview)).x + 32, 0);
  const point = { x: 8, y: 320 };
  const hitTarget = () => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, point);
  await expect.poll(hitTarget).toBe('IFRAME');
  const original = await bounds(drawing);
  const root = page.locator('html');
  await pressCommentPopupHandle(drawing);
  try {
    await expect(preview).toHaveCSS('pointer-events', 'none');
    await expect(root).not.toHaveCSS('user-select', 'none');
    await page.mouse.move(point.x, point.y);
    await expect(handle(drawing)).toHaveCSS('cursor', 'grabbing');
    await expect(root).toHaveCSS('user-select', 'none');
  } finally {
    await page.mouse.up();
  }
  await expect(preview).toHaveCSS('pointer-events', 'auto');
  await expect.poll(hitTarget).toBe('IFRAME');
  await expect(root).not.toHaveCSS('user-select', 'none');
  await expect(root).not.toHaveClass(/\bcomment-popup-(?:dragging|pointer-captured)\b/);
  await expect(handle(drawing)).toHaveCSS('cursor', 'grab');
  const moved = await bounds(drawing);
  expect(Math.hypot(moved.x - original.x, moved.y - original.y)).toBeGreaterThan(100);
  await viewportContains(drawing, 1440, 1000);
  await expect(drawing).toBeVisible();
});
