import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.js';

const desktopId = 'artboard-landing-desktop';
const mobileId = 'artboard-landing-mobile';

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function selectionOverlay(frame: Locator): Locator {
  return frame.locator('iframe').contentFrame().locator('[id^="helpra-selection-"]');
}

async function findBlankPointLeftOf(page: Page, frame: Locator): Promise<{ x: number; y: number }> {
  const surface = await page.locator('.workspace').boundingBox();
  const frameBox = await frame.boundingBox();
  if (!surface || !frameBox) throw new Error('Missing canvas or artboard bounds');
  const candidates = [
    { x: Math.max(surface.x + 8, frameBox.x - 24), y: Math.max(surface.y + 80, frameBox.y + 40) },
    { x: surface.x + 8, y: surface.y + 8 },
    { x: surface.x + 8, y: surface.y + surface.height - 20 },
  ];
  for (const point of candidates) {
    const isBlank = await page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return Boolean(
        hit &&
          hit.closest('.workspace') &&
          !hit.closest('.artboard, .canvas-annotation, [data-canvas-overlay], button, input, textarea, select, a'),
      );
    }, point);
    if (isBlank) return point;
  }
  throw new Error('Could not find a blank workspace point');
}

for (const action of [
  'empty canvas click',
  'blank artboard header click',
  'blank app header click',
  'Alt-click on blank artboard header',
  'Escape with host focus',
  'Escape with iframe focus',
] as const) {
  test(`${action} clears the preview outline and native selections even when repeated`, async ({ design, page }) => {
    const errors = collectPageErrors(page);

    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${desktopId}`);
    const frame = page.locator(`article[data-artboard-id="${desktopId}"]`);
    await expect(frame.locator('.preview-loading')).toHaveCount(0);
    await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
    await page.getByRole('button', { name: 'Уместить макет', exact: true }).click();

    const preview = frame.locator('iframe').contentFrame();
    const target = preview.locator('.eyebrow').first();
    const otherFrame = page.locator(`article[data-artboard-id="${mobileId}"]`);
    const otherTarget = otherFrame.locator('iframe').contentFrame().locator('.eyebrow').first();
    await expect(otherTarget).toBeAttached();
    await expect(otherFrame.locator('.preview-loading')).toHaveCount(0);
    await target.dblclick({ position: { x: 15, y: 6 } });
    await expect(frame).toHaveClass(/\bactive\b/);
    await expect(selectionOverlay(frame)).toBeVisible();
    const readPreviewSelection = () => target.evaluate(() => window.getSelection()?.toString());
    await expect.poll(readPreviewSelection).toMatch(/\S/);

    const escape = action.startsWith('Escape');
    const altKey = action.startsWith('Alt-click');
    let point = await findBlankPointLeftOf(page, frame);
    if (action === 'blank app header click') {
      const header = page.locator('.app-header');
      const bounds = await header.boundingBox();
      if (!bounds) throw new Error('Missing app header bounds');
      point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      expect(await header.evaluate((el, { x, y }) => document.elementFromPoint(x, y) === el, point)).toBe(true);
    } else if (!escape && action !== 'empty canvas click') {
      const label = frame.locator('.artboard-label');
      const bounds = await label.boundingBox();
      if (!bounds) throw new Error('Missing artboard header bounds');
      point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height - 3 };
      expect(await label.evaluate((el, { x, y }) => document.elementFromPoint(x, y) === el, point)).toBe(true);
    }

    const hostSelection = () => page.evaluate(() => window.getSelection()?.toString());
    const otherSelection = () => otherTarget.evaluate(() => window.getSelection()?.toString());
    for (const repeat of [false, true]) {
      if (action === 'Escape with host focus') await frame.locator('.frame-title').focus();
      if (action === 'Escape with iframe focus') await frame.locator('iframe').focus();
      if (repeat) {
        // A document can retain a range without sending a node selection to the editor.
        await target.evaluate((el) => window.getSelection()?.selectAllChildren(el));
      }
      await expect.poll(readPreviewSelection).toMatch(/\S/);
      await otherTarget.evaluate((el) => window.getSelection()?.selectAllChildren(el));
      await expect.poll(otherSelection).toMatch(/\S/);
      await frame.locator('.frame-title').evaluate((el) => window.getSelection()?.selectAllChildren(el));
      await expect.poll(hostSelection).toMatch(/\S/);

      if (altKey) await page.keyboard.down('Alt');
      try {
        if (escape) {
          const focus = action === 'Escape with host focus' ? '.frame-title' : 'iframe';
          await expect(frame.locator(focus)).toBeFocused();
          await page.keyboard.press('Escape');
        } else {
          await page.mouse.click(point.x, point.y);
        }
      } finally {
        if (altKey) await page.keyboard.up('Alt');
      }
      await expect(page.locator('.artboard.active')).toHaveCount(0);
      await expect.poll(() => new URL(page.url()).searchParams.has('artboardId')).toBe(false);
      await expect(selectionOverlay(frame)).toBeHidden();
      await expect.poll(readPreviewSelection).toBe('');
      await expect.poll(otherSelection).toBe('');
      await expect.poll(hostSelection).toBe('');
    }
    expect(errors).toEqual([]);
  });
}

test('empty canvas click clears both inner DOM highlight and artboard selection without breaking pan or drag', async ({
  design,
  page,
}) => {
  const errors = collectPageErrors(page);
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${desktopId}`);
  const activeFrame = page.locator('article.artboard.active');
  const desktopFrame = page.locator(`article[data-artboard-id="${desktopId}"]`);
  const mobileFrame = page.locator(`article[data-artboard-id="${mobileId}"]`);

  await expect(desktopFrame).toHaveClass(/\bactive\b/);
  await expect(desktopFrame.locator('iframe')).toHaveCount(1, { timeout: 60_000 });
  await expect(desktopFrame.locator('.preview-loading')).toHaveCount(0);

  // Case A: artboard-only selection clears on blank canvas click
  const blank = await findBlankPointLeftOf(page, desktopFrame);
  await page.mouse.click(blank.x, blank.y);
  await expect(activeFrame).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).searchParams.has('artboardId')).toBe(false);

  // Case B: inner DOM element selection (terracotta iframe highlight + inspector + active artboard) clears completely
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Контекстная панель' });
  const target = desktopFrame
    .locator('iframe')
    .contentFrame()
    .getByRole('button', { name: 'Start your workspace', exact: true });

  await target.click();
  await expect(activeFrame).toHaveAttribute('data-artboard-id', desktopId);
  await expect(panel.locator('.selection-title')).toContainText('button');
  await expect(selectionOverlay(desktopFrame)).toBeVisible();

  await desktopFrame.locator('.frame-title').click();
  await expect(activeFrame).toHaveAttribute('data-artboard-id', desktopId);
  await expect(panel.getByTestId('inspector-radius-section')).toBeVisible();
  await expect(panel.locator('.selection-title')).toHaveCount(0);
  await expect(selectionOverlay(desktopFrame)).toBeHidden();
  await target.click();
  await expect(panel.locator('.selection-title')).toContainText('button');

  // Case C: panning / dragging on blank space must NOT deselect
  await page.mouse.move(blank.x, blank.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(blank.x + 24, blank.y + 18);
  await page.mouse.up({ button: 'right' });
  await expect(activeFrame).toHaveAttribute('data-artboard-id', desktopId);
  await expect(panel.locator('.selection-title')).toContainText('button');
  await expect(selectionOverlay(desktopFrame)).toBeVisible();

  await page.mouse.move(blank.x, blank.y);
  await page.mouse.down();
  await page.mouse.move(blank.x + 22, blank.y + 22);
  await page.mouse.up();
  await expect(activeFrame).toHaveAttribute('data-artboard-id', desktopId);
  await expect(panel.locator('.selection-title')).toContainText('button');
  await expect(selectionOverlay(desktopFrame)).toBeVisible();

  // Natural click with tiny 5px jitter on empty canvas still deselects both DOM element and artboard
  const blankAfterPan = await findBlankPointLeftOf(page, desktopFrame);
  await page.mouse.move(blankAfterPan.x, blankAfterPan.y);
  await page.mouse.down();
  await page.mouse.move(blankAfterPan.x + 5, blankAfterPan.y);
  await page.mouse.up();

  await expect(activeFrame).toHaveCount(0);
  await expect(panel.getByText('Выберите элемент', { exact: true })).toBeVisible();
  await expect(selectionOverlay(desktopFrame)).toBeHidden();
  await expect.poll(() => new URL(page.url()).searchParams.has('artboardId')).toBe(false);

  // Case D: double-clicking an inactive artboard element selects it cleanly and blank click clears it
  await panel.getByRole('button', { name: 'Закрыть панель', exact: true }).click();
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'По экрану', exact: true }).click();
  const mobileTarget = mobileFrame.frameLocator('iframe').getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(mobileTarget).toBeInViewport();
  await mobileTarget.dblclick();
  await expect(activeFrame).toHaveAttribute('data-artboard-id', mobileId);
  await expect(selectionOverlay(mobileFrame)).toBeVisible();

  const blankForMobile = await findBlankPointLeftOf(page, mobileFrame);
  await page.mouse.click(blankForMobile.x, blankForMobile.y);
  await expect(activeFrame).toHaveCount(0);
  await expect(selectionOverlay(mobileFrame)).toBeHidden();
  expect(errors).toEqual([]);
});

for (const kind of ['native', 'shadow dialog', 'popover', 'aria', 'alertdialog', 'prevented'] as const) {
  test(`Escape dismisses the preview ${kind} before leaving Play`, async ({ design, page }) => {
    const errors = collectPageErrors(page);
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${desktopId}`);
    const frame = page.locator(`article[data-artboard-id="${desktopId}"]`);
    const preview = frame.locator('iframe').contentFrame();
    const body = preview.locator('body');
    const shell = page.locator('.app-shell');
    await expect(frame.locator('.preview-loading')).toHaveCount(0);
    await expect(body).toBeVisible();
    await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
    await expect(shell).toHaveClass(/\bplay-mode\b/);

    await body.evaluate((root, kind) => {
      const overlay = document.createElement(kind === 'native' || kind === 'shadow dialog' ? 'dialog' : 'div');
      overlay.id = 'escape-test-overlay';
      const button = document.createElement('button');
      button.textContent = 'Preview action';
      overlay.append(button);
      if (kind === 'shadow dialog') {
        const host = document.createElement('div');
        root.append(host);
        host.attachShadow({ mode: 'open' }).append(overlay);
      } else root.append(overlay);
      if (overlay instanceof HTMLDialogElement) {
        overlay.showModal();
      } else if (kind === 'popover') {
        overlay.popover = 'auto';
        overlay.showPopover();
      } else {
        if (kind === 'aria') overlay.setAttribute('role', 'dialog');
        if (kind === 'alertdialog') overlay.setAttribute('role', 'alertdialog');
        window.addEventListener('keydown', (event) => {
          if (event.key !== 'Escape') return;
          if (kind === 'prevented') event.preventDefault();
          overlay.hidden = true;
        }, { once: true });
      }
      button.focus();
    }, kind);
    const overlay = preview.locator('#escape-test-overlay');
    await expect(overlay.getByRole('button')).toBeFocused();
    await page.evaluate((previewOrigin) => {
      window.addEventListener('message', (event) => {
        if (event.origin === previewOrigin && event.data === 'escape-test-settled') {
          document.body.dataset.escapeTestSettled = 'true';
        }
      });
    }, design.previewOrigin);
    await page.keyboard.press('Escape');
    await expect(overlay).toBeHidden();
    // Wait for earlier preview messages to reach the host before checking that Play stayed active.
    await overlay.evaluate(() => {
      setTimeout(() => parent.postMessage('escape-test-settled', '*'), 0);
    });
    await expect(page.locator('body')).toHaveAttribute('data-escape-test-settled', 'true');
    await expect(shell).toHaveClass(/\bplay-mode\b/);
    await expect(frame).toHaveClass(/\bactive\b/);
    await overlay.evaluate((element) => element.remove());

    await frame.locator('iframe').focus();
    await page.keyboard.press('Escape');
    await expect(shell).not.toHaveClass(/\bplay-mode\b/);
    await expect(frame).not.toHaveClass(/\bactive\b/);
    expect(errors).toEqual([]);
  });
}
