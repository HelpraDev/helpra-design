import type { Locator, Page } from '@playwright/test';
import { commentTargetPoint, pickCommentTarget } from '../ui/comment-target.js';
import { canvasUrl } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { commentsSchema } from './comments.js';
import { expect, test, type DesignScenario } from './fixture.js';

async function openCanvas(page: Page, design: DesignScenario) {
  await page.goto(canvasUrl(design));
  const workspace = page.locator('.workspace');
  await expect(workspace).not.toHaveAttribute('data-canvas-opening');
  const artboard = page.locator('article.artboard.active');
  const iframe = artboard.locator('[data-preview-layer="current"] iframe');
  const target = iframe.contentFrame().getByRole('button', { name: 'Start your workspace', exact: true });
  await expect(target).toBeVisible();
  return {
    workspace, artboard, iframe, target,
    tool: page.getByRole('button', { name: 'Оставить комментарий', exact: true }),
    draft: page.getByRole('region', { name: 'Новый комментарий' }),
    outline: page.locator('.comment-area-outline'),
  };
}

async function pickRegion(page: Page, target: Locator) {
  const { x, y } = await commentTargetPoint(target);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 52, y - 34, { steps: 5 });
  await page.mouse.up();
}

test('Escape exits comment placement from the header, canvas and document body', async ({ page, design }) => {
  const { tool, workspace, artboard } = await openCanvas(page, design);
  const overlay = artboard.locator('[data-comment-pick]');
  await tool.click();
  await expect(tool).toBeFocused();
  await expect(overlay).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
  await expect(overlay).toHaveCount(0);

  await workspace.press('c');
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(tool).toHaveAttribute('aria-pressed', 'false');

  await workspace.press('c');
  await workspace.blur();
  await expect(page.locator('body')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
});

test('Escape exits placement while the approvals panel is open', async ({ page, design }) => {
  const { tool } = await openCanvas(page, design);
  const approvals = page.getByRole('button', { name: 'На одобрение', exact: true });
  await approvals.click();
  await expect(approvals).toHaveAttribute('aria-expanded', 'true');
  await tool.click();
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
  await expect(approvals).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(approvals).toHaveAttribute('aria-expanded', 'false');
});

test('Escape crosses the preview boundary when the iframe has focus', async ({ page, design }) => {
  const { iframe, target, tool } = await openCanvas(page, design);
  await target.click();
  await target.hover();
  await tool.click();
  await iframe.focus();
  await expect(iframe).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(tool).toHaveAttribute('aria-pressed', 'false');

  // Authored preview code can stop key propagation before it reaches the preview document.
  await target.evaluate(() => window.addEventListener('keydown', event => {
    if (event.key === 'Escape') event.stopPropagation();
  }, { capture: true, once: true }));
  await tool.click();
  await iframe.focus();
  await expect(iframe).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
});

test('Escape releases a held region gesture after focus moves to the toolbar', async ({ page, design }) => {
  const { artboard, target, tool, draft } = await openCanvas(page, design);
  const point = await commentTargetPoint(target);
  const overlay = artboard.locator('[data-comment-pick]');
  const rect = overlay.locator('.region-rect');
  await tool.click();
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  try {
    await page.mouse.move(point.x + 65, point.y + 36, { steps: 4 });
    await expect(rect).toBeVisible();
    await tool.focus();
    await page.keyboard.press('Escape');
    await expect(rect).toHaveCount(0);
    await expect(tool).toHaveAttribute('aria-pressed', 'false');
    // Re-enter placement with the original pointer still held.
    await tool.press('Enter');
    await expect(overlay).toBeVisible();
    await page.mouse.move(point.x + 80, point.y + 50);
    await expect(rect).toHaveCount(0);
  } finally {
    await page.mouse.up();
  }
  await expect(draft).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
});

test('Escape cancels empty and typed drafts, while the close button keeps placement active', async ({ page, design }) => {
  const { target, tool, draft, outline } = await openCanvas(page, design);
  const message = draft.getByRole('textbox', { name: 'Текст комментария' });
  await tool.click();
  await pickCommentTarget(page, target);
  await expect(message).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(draft).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
  await expect(tool).toBeFocused();

  await tool.click();
  await pickRegion(page, target);
  await message.fill('Черновик с текстом');
  await expect(outline).toBeVisible();
  const prevented = await message.evaluate(input => !input.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true, isComposing: true,
  })));
  expect(prevented).toBe(false);
  await expect(message).toHaveValue('Черновик с текстом');
  await page.keyboard.press('Escape');
  await expect(draft).toHaveCount(0);
  await expect(outline).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'false');

  await tool.click();
  await pickCommentTarget(page, target);
  await expect(message).toHaveValue('');
  await draft.getByRole('button', { name: 'Закрыть комментарий' }).click();
  await expect(draft).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'true');

  await pickCommentTarget(page, target);
  await draft.getByRole('button', { name: 'Прикрепить изображение' }).press('Escape');
  await expect(draft).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
  const comments = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  expect(comments.threads).toHaveLength(0);
});

test('Escape closes the delivery menu first, then cancels the draft', async ({ page, design }) => {
  await installHost(page, 'light', 'ru', () => Promise.resolve({ delivered: true }));
  const { target, tool, draft } = await openCanvas(page, design);
  await tool.click();
  await pickCommentTarget(page, target);
  const message = draft.getByRole('textbox', { name: 'Текст комментария' });
  await message.fill('Черновик со способом отправки');
  const options = draft.getByRole('button', { name: 'Способ отправки' });
  await options.press('ArrowDown');
  const menu = page.getByRole('menu', { name: 'Способ отправки' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(options).toBeFocused();
  await expect(message).toHaveValue('Черновик со способом отправки');
  await page.keyboard.press('Escape');
  await expect(draft).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
});

test('Escape clears the preview outline when a draft is still waiting for its target', async ({ page, design }) => {
  await page.addInitScript(controlOrigin => {
    if (location.origin !== controlOrigin) return;
    window.addEventListener('message', (event: MessageEvent<unknown>) => {
      const value = event.data;
      if (value && typeof value === 'object' && 'type' in value && value.type === 'selection') {
        event.stopImmediatePropagation();
      }
    }, true);
  }, design.controlOrigin);
  const { iframe, target, tool, draft } = await openCanvas(page, design);
  const previewOutline = iframe.contentFrame().locator('[id^="helpra-selection-"]');
  await tool.click();
  await pickCommentTarget(page, target);
  await expect(previewOutline).toBeVisible();
  await expect(draft.getByRole('textbox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(draft).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
  await expect(previewOutline).toBeHidden();
});

test('Escape closes a saved discussion before leaving placement mode', async ({ page, design }) => {
  const { target, tool, draft, outline } = await openCanvas(page, design);
  await tool.click();
  await pickRegion(page, target);
  await draft.getByRole('textbox').fill('Проверка обсуждения');
  await draft.getByRole('button', { name: 'Добавить комментарий' }).click();
  const thread = page.getByRole('region', { name: 'Обсуждение комментария' });
  const reply = thread.getByRole('textbox', { name: 'Ответ в обсуждении' });
  const pin = page.getByRole('button', { name: 'Открыть обсуждение' });
  await expect(reply).toBeFocused();
  await expect(outline).toBeVisible();
  await reply.fill('Незавершённый ответ');
  await page.keyboard.press('Escape');
  await expect(thread).toHaveCount(0);
  await expect(outline).toHaveCount(0);
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
  await expect(pin).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(tool).toHaveAttribute('aria-pressed', 'false');
  await expect(pin).toHaveCount(0);
  await expect(tool).toBeFocused();
});
