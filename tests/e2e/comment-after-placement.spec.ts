import { commentTargetPoint } from '../ui/comment-target.js';
import type { Locator } from '@playwright/test';
import { z } from 'zod';
import { drawOnArtboard } from '../ui/pencil-drawing.js';
import { threadSchema } from './comments.js';
import { test, expect } from './fixture.js';

const mutation = z.object({ data: z.object({ artboardId: z.string(), contentRevision: z.string() }) });
const savedComment = z.object({ data: threadSchema });

test('comments and C02 save on placed artboards and their source in the same session', async ({ design, page }) => {
  const sourceId = 'artboard-landing-desktop';
  const artboard = (id: string) => page.locator(`article[data-artboard-id="${id}"]`);
  const source = artboard(sourceId);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${sourceId}`);
  const documentTimeOrigin = await page.evaluate(() => performance.timeOrigin);
  const zoom = page.getByRole('button', { name: 'Масштаб', exact: true });
  await zoom.click();
  await page.getByRole('button', { name: '25%', exact: true }).click();
  const heading = (board: Locator) => board.frameLocator('iframe').locator('[data-design-id="hero-title"]');
  await expect(heading(source)).toBeVisible();
  const originalPreview = await source.locator('iframe').getAttribute('src');
  const catcher = page.getByTestId('ghost-placement-catcher');
  const composer = page.getByRole('region', { name: 'Новый комментарий' });
  const toggle = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  const warning = page.getByText(/^Цель комментария проверяется или устарела/);

  async function place(operation: string, x: number, y: number) {
    const response = page.waitForResponse(`**/api/operations/${operation}`);
    await catcher.click({ position: { x, y } });
    const saved = await response;
    expect(saved.ok()).toBe(true);
    return mutation.parse(await saved.json()).data;
  }

  async function submit(button: Locator, id: string, revision?: string) {
    await expect(button).toBeEnabled();
    const response = page.waitForResponse('**/api/operations/design_create_comment');
    await button.click();
    const saved = await response;
    expect(saved.ok()).toBe(true);
    const { data } = savedComment.parse(await saved.json());
    expect(data.target.artboardId).toBe(id);
    if (revision) expect(data.observed.contentRevision).toBe(revision);
    return data;
  }

  async function closeSavedComment(id: string) {
    const thread = page.locator(`.canvas-thread-popup[data-thread-id="${id}"]`);
    await expect(thread).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(thread).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  }

  async function comment(target: Locator, id: string, revision?: string, kind = 'node') {
    await toggle.click();
    const point = await commentTargetPoint(target);
    await page.mouse.click(point.x, point.y);
    await composer.getByRole('textbox', { name: 'Текст комментария' }).fill(`Комментарий на ${id}`);
    expect(await warning.count()).toBe(0);
    const thread = await submit(composer.getByRole('button', { name: 'Добавить комментарий' }), id, revision);
    expect(thread.target.kind).toBe(kind);
    await expect(composer).toHaveCount(0);
    await expect(page.locator(`.comment-pin[data-thread-id="${thread.id}"]`)).toBeVisible();
    await closeSavedComment(thread.id);
  }

  async function drawing(board: Locator, id: string, revision?: string) {
    const draft = await drawOnArtboard(page, board);
    await draft.getByRole('textbox', { name: 'Текст комментария к рисунку' }).fill(`Рисунок на ${id}`);
    const thread = await submit(draft.getByRole('button', { name: 'Сохранить', exact: true }), id, revision);
    expect(thread.drawingGeometry?.layers.map(layer => layer.artboardId)).toEqual([id]);
    await expect(draft).toHaveCount(0);
    await closeSavedComment(thread.id);
  }

  await source.getByTestId('artboard-clone-btn').click();
  await expect(page.getByTestId('ghost-artboard')).toHaveAttribute('data-ghost-kind', 'clone');
  const clone = await place('design_duplicate_artboard', 1160, 620);
  const cloneBoard = artboard(clone.artboardId);
  await expect(heading(cloneBoard)).toBeVisible();
  await comment(heading(cloneBoard), clone.artboardId, clone.contentRevision);
  await comment(heading(source), sourceId);
  await drawing(cloneBoard, clone.artboardId, clone.contentRevision);
  await drawing(source, sourceId);
  await expect(source.locator('iframe')).toHaveAttribute('src', originalPreview ?? '');

  await page.getByTestId('tool-add-artboard').click();
  const blank = await place('design_create_artboard', 450, 735);
  const blankBoard = artboard(blank.artboardId);
  await expect(blankBoard.locator('iframe')).toBeVisible();
  await comment(blankBoard.locator('iframe'), blank.artboardId, blank.contentRevision, 'region');
  await drawing(blankBoard, blank.artboardId, blank.contentRevision);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentTimeOrigin);
  expect(errors).toEqual([]);
});
