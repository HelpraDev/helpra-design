import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { expect, type DesignScenario } from './fixture.js';
import type { T3Fixture } from '../fixtures/t3code.js';
import { pickCommentTarget } from '../ui/comment-target.js';

export const desktopBoard = 'artboard-landing-desktop';
const messageSchema = z.object({ data: z.object({ id: z.string() }) });

export function requireT3(design: DesignScenario): T3Fixture {
  if (!design.t3) throw new Error('T3 fixture is disabled');
  return design.t3;
}

export function canvasUrl(design: DesignScenario, board = desktopBoard) {
  return design.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: board });
}

export async function openComment(page: Page, targetText = 'Start your workspace') {
  const target = page.frameLocator('article.artboard.active iframe').getByRole('button', { name: targetText, exact: true });
  await expect(target).toBeVisible();
  const tool = page.getByRole('button', { name: /^(Оставить комментарий|Leave comment)$/ });
  if (await tool.getAttribute('aria-pressed') !== 'true') await tool.click();
  await pickCommentTarget(page, target);
  const composer = page.locator('.canvas-comment-composer');
  await expect(composer).toBeVisible();
  return composer;
}

export async function chooseT3(page: Page, form: Locator, id: string) {
  const trigger = form.locator('.agent-delivery-picker > button');
  await trigger.click();
  const picker = page.locator('.agent-delivery-popover:visible');
  const destination = t3Target(picker, id);
  const t3Tab = picker.getByRole('button', { name: 'T3 Code', exact: true });
  await expect(destination.or(t3Tab).first()).toBeVisible();
  if (await t3Tab.count()) await t3Tab.click();
  await destination.click();
  await expect(picker).toBeHidden();
  const tooltip = /^T3 Code · /;
  await expect(trigger).toHaveAttribute(await trigger.getAttribute('data-connection-picker') ? 'aria-description' : 'data-tooltip', tooltip);
}

export function t3Target(picker: Locator, id: string) {
  return picker.getByRole('radio', { name: new RegExp(id) })
    .or(picker.getByRole('radio').and(picker.locator('[data-tooltip*="' + id + '"]')));
}

export async function sendCommentNow(form: Locator) {
  const label = /^(Отправить|Send)$/;
  const send = form.getByRole('button', { name: label });
  if (!await send.count()) await selectCommentDelivery(form.page(), form, label);
  await send.click();
}

export async function selectCommentDelivery(page: Page, form: Locator, label: string | RegExp) {
  await form.getByRole('button', { name: /^(Способ отправки|Delivery options)$/ }).click();
  await page.getByRole('menuitemradio', { name: label, exact: true }).click();
}

export async function addCommentToPool(page: Page, form: Locator) {
  const label = /^(В пул|Add to pool)$/;
  await selectCommentDelivery(page, form, label);
  await form.getByRole('button', { name: label }).click();
}

export async function saveCommentLocally(page: Page, form: Locator) {
  const save = form.getByRole('button', { name: /^(Сохранить|Save|Добавить комментарий|Add a comment)$/ });
  const options = form.getByRole('button', { name: /^(Способ отправки|Delivery options)$/ });
  await expect(save.or(options).first()).toBeVisible();
  if (await options.count()) {
    await selectCommentDelivery(page, form, /^(Сохранить|Save)$/);
  }
  await save.click();
}

export async function saveComment(page: Page, form: Locator, body: string, intent: 'save' | 'send' = 'save') {
  await form.getByRole('textbox', { name: /Текст комментария|Comment text/ }).fill(body);
  const saved = page.waitForResponse(response => response.url().endsWith('/design_create_comment') && response.request().method() === 'POST');
  if (intent === 'send') await sendCommentNow(form);
  else await saveCommentLocally(page, form);
  const response = await saved;
  return messageSchema.parse(await response.json()).data.id;
}

export async function openPencilComposer(page: Page) {
  const board = page.locator('article[data-artboard-id="' + desktopBoard + '"]');
  await expect(board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  await page.getByTestId('tool-pencil').click();
  const rect = await board.locator('.artboard-paper').boundingBox();
  if (!rect) throw new Error('Missing board');
  const x = rect.x + rect.width * 0.42, y = rect.y + rect.height * 0.45;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 48, y + 28, { steps: 5 });
  await page.mouse.up();
  await page.getByTestId('pencil-confirm').click();
  const composer = page.getByTestId('drawing-composer');
  await expect(composer).toBeVisible();
  return composer;
}
