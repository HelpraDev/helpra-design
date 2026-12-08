import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Response } from '@playwright/test';
import sharp from 'sharp';
import { fakeOrca } from '../fixtures/orca.js';
import { board, boardPositions, boards, dragGroup, openGroupMenu, selectedBoards, selectPage, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { expectBottomRightToast } from '../ui/toast-geometry.js';
import { test, expect, type DesignScenario } from './fixture.js';
import { applySchema } from './schemas.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const orca = fakeOrca();
const canvasId = 'canvas-landing';
const pageId = 'page-landing';
const firstId = 'artboard-landing-desktop';
const secondId = 'artboard-landing-mobile';
const thirdId = 'artboard-landing-variant';
const thirdName = 'Landing variant';
const captureDir = process.env.HELPRA_MULTISELECT_CAPTURE_DIR;

test.use({ userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0', deviceScaleFactor: 2,
  permissions: ['clipboard-read', 'clipboard-write'], reducedMotion: 'reduce',
  orcaCommand: async ({}, use) => { await use(orca.run); } });

async function seed({ client, workingCopyId, contentRevision }: DesignScenario, theme: 'dark' | 'light') {
  return client.operation('design_batch_topology', { workingCopyId, operationId: 'multiselect-fixture', expectedRevision: contentRevision,
    steps: [
      { kind: 'move', entity: 'artboard', id: firstId, value: { position: { x: 0, y: 0 } } },
      { kind: 'move', entity: 'artboard', id: secondId, value: { position: { x: 1210, y: 45 } } },
      { kind: 'create', entity: 'artboard', id: thirdId, parentId: pageId, value: { name: thirdName, theme,
        viewport: { width: 680, height: 700 }, position: { x: 1710, y: 25 }, entrypoint: { kind: 'html', path: 'src/landing.html' } } },
      { kind: 'create', entity: 'page', parentId: canvasId, value: { name: 'Destination' } },
    ],
  }, applySchema);
}

for (const [theme, language] of [['dark', 'ru'], ['light', 'en'], ['light', 'ru'], ['dark', 'en']] as const) {
  const copy = language === 'ru' ? {
    count: 'Выбрано: 2', heading: 'Выбрано: 3 макета', links: 'Копировать ссылки (3)', send: 'Отправить агенту (3)…',
    composer: 'Отправить агенту', submit: 'Отправить (2)', approve: 'Одобрен', move: 'Переместить на страницу', deleted: 'Удалено 6 макетов',
  } : {
    count: 'Selected: 2', heading: 'Selected: 3 screens', links: 'Copy links (3)', send: 'Send to agent (3)…',
    composer: 'Send to agent', submit: 'Send (2)', approve: 'Approved', move: 'Move to page', deleted: 'Deleted 6 screens',
  };
  const keep = theme === 'dark' && language === 'en' ? 1 : 2;

  test(`C03–C05 canvas multiselection in local ${theme}/${language}`, async ({ design, page }) => {
    const { workingCopyId, controlOrigin, previewOrigin } = design;
    Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: controlOrigin, sent: [], active: true, agentOpen: true, fail: false });
    await seed(design, theme);
    await setCanvasPreferences(page, theme, language);
    const url = `${controlOrigin}/?${new URLSearchParams({ workingCopyId, canvasId, pageId })}`;
    await page.goto(url);
    await expect(boards(page)).toHaveCount(3);
    await expect(board(page, firstId).frameLocator('iframe').locator('body')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    const cart = page.locator('.canvas-space');
    await page.locator('.zoom-readout button').click();
    await page.locator('.zoom-menu').getByRole('button', { name: language === 'ru' ? 'По экрану' : 'Fit screen', exact: true }).click();
    await expect(cart).not.toHaveAttribute('style', /scale\(1\)/);
    const camera = await cart.getAttribute('style');
    const first = await board(page, firstId).locator('.artboard-paper').boundingBox();
    const second = await board(page, secondId).locator('.artboard-paper').boundingBox();
    if (!first || !second) throw new Error('Missing frame geometry');
    await page.mouse.move(first.x - 14, first.y - 42);
    await page.mouse.down();
    await page.mouse.move(second.x + second.width / 2, second.y + 120, { steps: 8 });
    await expect(page.getByTestId('canvas-marquee')).toHaveText(copy.count);
    await expect(selectedBoards(page)).toHaveCount(2);
    if (captureDir) {
      await mkdir(captureDir, { recursive: true });
      await page.screenshot({ path: join(captureDir, `c03-${theme}.png`), animations: 'disabled' });
    }
    await page.mouse.up();
    await expect(page.getByTestId('canvas-group-bounds')).toBeVisible();
    const third = await board(page, thirdId).locator('.artboard-paper').boundingBox();
    if (!third) throw new Error('Missing third frame geometry');
    await page.keyboard.down('Shift');
    await page.mouse.move(third.x + third.width / 2, third.y - 65);
    await page.mouse.down();
    await page.mouse.move(third.x + third.width / 2 + 30, third.y + 60, { steps: 4 });
    await expect(selectedBoards(page)).toHaveCount(3);
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await expect(selectedBoards(page)).toHaveCount(3);
    const thirdTitle = board(page, thirdId).locator('.frame-title');
    await thirdTitle.click({ modifiers: ['Shift'] });
    await expect(selectedBoards(page)).toHaveCount(2);
    await thirdTitle.click({ modifiers: ['Shift'] });
    await expect(selectedBoards(page)).toHaveCount(3);
    await thirdTitle.click({ modifiers: ['Shift'] });
    await thirdTitle.click({ button: 'right' });
    await expect(page.locator('.context-menu-artboard-group')).toBeHidden();
    await expect(board(page, thirdId)).toHaveClass(/\bactive\b/);
    await page.keyboard.press('Escape');
    await selectPage(page, 3);
    await page.keyboard.press('Escape');
    await expect(selectedBoards(page)).toHaveCount(0);
    await selectPage(page, 3);
    await page.mouse.click(first.x - 14, first.y - 42);
    await expect(selectedBoards(page)).toHaveCount(0);
    await selectPage(page, 3);

    let menu = await openGroupMenu(page);
    await expect(menu).toContainText(copy.heading);
    await expect(menu.locator('button[role="menuitemradio"][aria-checked="true"]')).toHaveCount(1);
    await expectCompactPopup(menu, theme, 'lift');
    if (captureDir) await page.screenshot({ path: join(captureDir, `c04-${theme}.png`), animations: 'disabled' });
    await menu.getByRole('menuitem', { name: copy.links }).click();
    const links = (await page.evaluate(() => navigator.clipboard.readText())).split('\n').map(line => new URL(line));
    expect(links.map(link => link.searchParams.get('artboardId'))).toEqual([firstId, secondId, thirdId]);
    for (const link of links) {
      expect([...link.searchParams.keys()]).toEqual(['workingCopyId', 'canvasId', 'pageId', 'artboardId']);
      expect(link.origin).toBe(controlOrigin);
    }

    menu = await openGroupMenu(page);
    await menu.getByRole('menuitem', { name: copy.send }).click();
    const composer = page.getByRole('dialog', { name: copy.composer });
    await expect(composer).toBeVisible();
    await expect(composer.locator('.agent-target-label')).toHaveText('Orca · Demo agent');
    const chips = composer.locator('.canvas-task-chip');
    await expect(chips).toHaveCount(3);
    await expectCompactPopup(composer, theme, 'lift');
    await chips.first().hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toHaveText('landing desktop');
    await expectCompactPopup(tooltip, theme, 'lift');
    await expect(tooltip).toHaveCSS('pointer-events', 'none');
    if (theme === 'light') await expect(composer.getByRole('button', { name: language === 'ru' ? 'Отправить (3)' : 'Send (3)' }))
      .toHaveCSS('color', 'rgb(255, 255, 255)');
    if (captureDir) await page.screenshot({ path: join(captureDir, `c05-${theme}.png`), animations: 'disabled' });
    const remove = chips.last().getByRole('button');
    await remove.hover();
    await expect(tooltip).toHaveText(thirdName);
    const button = await remove.boundingBox();
    if (!button) throw new Error('Missing remove button bounds');
    const point = { x: button.x + button.width / 2, y: button.y + button.height / 2 };
    // Keep a real tooltip over its own remove button to exercise pointer pass-through.
    await tooltip.evaluate((element, center) => {
      if (!(element instanceof HTMLElement)) throw new Error('Missing HTML tooltip');
      const { width, height } = element.getBoundingClientRect();
      element.style.left = `${center.x - width / 2}px`;
      element.style.top = `${center.y - height / 2}px`;
    }, point);
    const hint = await tooltip.boundingBox();
    if (!hint) throw new Error('Missing overlapping tooltip bounds');
    expect(point.x).toBeGreaterThan(hint.x);
    expect(point.x).toBeLessThan(hint.x + hint.width);
    expect(point.y).toBeGreaterThan(hint.y);
    expect(point.y).toBeLessThan(hint.y + hint.height);
    expect(await remove.evaluate((element, { x, y }) => element.contains(document.elementFromPoint(x, y)), point)).toBe(true);
    await page.mouse.click(point.x, point.y);
    await expect(chips).toHaveCount(2);
    if (keep === 1) await chips.last().getByRole('button').click();
    await composer.getByRole('textbox').fill(language === 'ru'
      ? 'Выровняй отступы в шапке и проверь светлую тему.' : 'Align the header spacing and check the light theme.');
    const evidence = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#bf7958' } }).png().toBuffer();
    if (theme === 'light') {
      const event = language === 'en' ? 'paste' : 'drop';
      await composer.getByRole('textbox').evaluate((field, { bytes, event }) => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(bytes)], 'example.png', { type: 'image/png' }));
        field.dispatchEvent(event === 'paste' ? new ClipboardEvent(event, { bubbles: true, clipboardData: data })
          : new DragEvent(event, { bubbles: true, dataTransfer: data }));
      }, { bytes: Array.from(evidence), event });
    } else await composer.locator('input[type=file]').setInputFiles({ name: 'example.png', mimeType: 'image/png', buffer: evidence });
    await expect(composer.getByAltText('example.png')).toBeVisible();
    await composer.getByRole('textbox').press('Control+a');
    await expect(selectedBoards(page)).toHaveCount(3);
    await composer.getByRole('button', { name: keep === 1 ? 'Send (1)' : copy.submit }).click();
    await expect(composer).toBeHidden();
    expect(orca.state.sent).toHaveLength(1);
    expect(orca.state.sent[0]).toContain(links[0]?.href);
    if (keep === 1) expect(orca.state.sent[0]).not.toContain(secondId);
    else expect(orca.state.sent[0]).toContain(links[1]?.href);
    expect(orca.state.sent[0]).not.toContain(thirdId);
    expect(orca.state.sent[0]).not.toMatch(/base64|data:image/);
    const attachment = /Files: `([^`]+)`/.exec(orca.state.sent[0] ?? '')?.[1];
    if (!attachment) throw new Error('The delivered Markdown has no attachment path');
    expect(await readFile(attachment)).toEqual(evidence);

    menu = await openGroupMenu(page);
    await menu.getByRole('menuitemradio', { name: copy.approve, exact: true }).click();
    menu = await openGroupMenu(page);
    await expect(menu.getByRole('menuitemradio', { name: copy.approve, exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');

    const originals = await boardPositions(selectedBoards(page));
    const layoutResponses: number[] = [];
    const recordLayoutResponse = (response: Response) => {
      if (response.url().endsWith('/design_batch_topology')) layoutResponses.push(response.status());
    };
    page.on('response', recordLayoutResponse);
    await dragGroup(page, 72, 95);
    await expect.poll(() => boardPositions(selectedBoards(page))).not.toEqual(originals);
    const moved = await boardPositions(selectedBoards(page));
    const delta = moved[0]?.map((value, axis) => value - (originals[0]?.[axis] ?? 0));
    expect(moved.map((position, index) => position.map((value, axis) => value - (originals[index]?.[axis] ?? 0))))
      .toEqual([delta, delta, delta]);
    await page.locator('body').dispatchEvent('keydown', { code: 'KeyZ', key: 'я', ctrlKey: true });
    await expect.poll(() => boardPositions(boards(page))).toEqual(originals);
    await page.locator('body').dispatchEvent('keydown', { code: 'KeyY', key: 'н', ctrlKey: true });
    await expect.poll(() => boardPositions(boards(page))).toEqual(moved);
    await expect(cart).toHaveAttribute('style', camera ?? '');
    await expect.poll(() => layoutResponses).toEqual([200, 200, 200]);
    page.off('response', recordLayoutResponse);
    await page.reload();
    await expect.poll(() => boardPositions(boards(page))).toEqual(moved);
    await page.keyboard.press('Control+z');
    await expect.poll(() => boardPositions(boards(page))).toEqual(originals);
    await page.keyboard.press('Control+y');
    await expect.poll(() => boardPositions(boards(page))).toEqual(moved);
    await expect(cart).toHaveAttribute('style', camera ?? '');
    await selectPage(page, 3);

    await expect(page.locator('main.editor-center')).toHaveAttribute('aria-busy', 'false');
    await page.locator('.workspace').focus();
    await page.keyboard.press('Control+d');
    await expect(page.getByTestId('ghost-placement-catcher')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('ghost-placement-catcher')).toBeHidden();
    await expect(boards(page)).toHaveCount(3);
    await page.keyboard.press('Control+d');
    await expect(page.getByTestId('ghost-placement-catcher')).toBeVisible();
    await page.mouse.click(320, 605);
    await expect(boards(page)).toHaveCount(6);
    await expect(selectedBoards(page)).toHaveCount(3);
    const clone = await boardPositions(selectedBoards(page));
    const offsets = (rows: number[][]) => rows.map(row => row.map((coordinate, axis) => coordinate - (rows[0]?.[axis] ?? 0)));
    expect(offsets(clone)).toEqual(offsets(moved));

    await page.keyboard.press('Control+c');
    await page.keyboard.press('Control+v');
    await expect(boards(page)).toHaveCount(9);
    await expect(selectedBoards(page)).toHaveCount(3);
    expect(offsets(await boardPositions(selectedBoards(page)))).toEqual(offsets(clone));
    menu = await openGroupMenu(page, selectedBoards(page).last());
    await menu.getByRole('menuitem', { name: copy.move }).click();
    const dest = page.getByRole('menuitem', { name: 'Destination', exact: true });
    await expect(dest).toBeVisible();
    await dest.click();
    await expect(boards(page)).toHaveCount(6);
    await expect(page.locator('main.editor-center')).toHaveAttribute('aria-busy', 'false');

    const missing: string[] = [];
    page.on('response', response => {
      if (response.status() === 404 && [controlOrigin, previewOrigin].includes(new URL(response.url()).origin)) missing.push(response.url());
    });
    await selectPage(page, 6);
    await page.keyboard.press('Delete');
    await expect(boards(page)).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: copy.deleted })).toBeVisible();
    await page.reload();
    await expect(page.locator('.workspace')).toBeVisible();
    await page.keyboard.press('Control+z');
    await expect(boards(page)).toHaveCount(6);
    await expect(board(page, firstId).frameLocator('iframe').locator('body')).toBeVisible();
    await expect(cart).toHaveAttribute('style', camera ?? '');
    await page.keyboard.press('Control+y');
    await expect(boards(page)).toHaveCount(0);
    const deletion = page.getByRole('status').filter({ hasText: copy.deleted });
    await expectBottomRightToast(page, deletion);
    await deletion.getByRole('button', { name: language === 'ru' ? 'Отменить' : 'Undo', exact: true }).click();
    await expect(boards(page)).toHaveCount(6);
    await expect(board(page, firstId).frameLocator('iframe').locator('body')).toBeVisible();
    expect(missing).toEqual([]);
    await page.locator('.workspace').focus();
    await page.keyboard.down('Space');
    await page.mouse.move(900, 100);
    await page.mouse.down();
    await page.mouse.move(960, 155, { steps: 5 });
    await expect(page.getByTestId('canvas-marquee')).toHaveCount(0);
    await page.mouse.up();
    await page.keyboard.up('Space');
    await expect(cart).not.toHaveAttribute('style', camera ?? '');
  });
}
