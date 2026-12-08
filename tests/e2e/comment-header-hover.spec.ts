import type { Locator, TestInfo } from '@playwright/test';
import { canvasUrl, openComment, saveComment } from './agent-delivery-steps.js';
import { test } from './comment-browser-test.js';
import { commentPopupHandle, popupBounds } from './comment-popup-drag-steps.js';
import { expect } from './fixture.js';

const labels = {
  ru: { title: 'Новый комментарий', context: 'Контекст и проверка', close: 'Закрыть комментарий' },
  en: { title: 'New comment', context: 'Context and validation', close: 'Close comment' },
};

async function titleBounds(title: Locator) {
  return title.evaluate(button => {
    const range = document.createRange();
    range.selectNodeContents(button);
    const { x, y, width, height } = range.getBoundingClientRect();
    return { x, y, width, height };
  });
}

async function expectHeaderHover(card: Locator, trigger: Locator, part: 'draft' | 'thread', closeName: string, info: TestInfo) {
  const header = commentPopupHandle(card);
  const close = header.getByRole('button', { name: closeName, exact: true });
  const content = async () => part === 'draft' ? [await titleBounds(trigger)] : Promise.all([
    popupBounds(trigger.locator('.comment-avatar')),
    popupBounds(trigger.locator('.thread-detail-byline strong')),
    popupBounds(trigger.locator('.thread-detail-byline .truncate')),
  ]);
  await expect(header).toHaveCSS('cursor', 'grab');
  await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const relativeToCard = (panel: { x: number; y: number }, items: Awaited<ReturnType<typeof content>>) =>
    items.map(({ x, y }) => ({ x: x - panel.x, y: y - panel.y }));
  const before = relativeToCard(await popupBounds(card), await content());
  expect(before.map(item => item.x)).toEqual(part === 'draft' ? [16] : [13, 47, 47]);
  expect(before.map(item => item.y)).toEqual(part === 'draft' ? [21.796875] : [13, 17, 33.59375]);
  await trigger.hover();
  await expect(trigger).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(trigger).toHaveCSS('border-top-width', '0px');
  await expect(trigger).toHaveCSS('box-shadow', 'none');
  const [panel, surface, dismiss, items] = await Promise.all([
    popupBounds(card), popupBounds(trigger), popupBounds(close), content(),
  ]);
  await info.attach(`${part}-geometry`, { body: JSON.stringify({ panel, surface, dismiss, items }), contentType: 'application/json' });
  expect(relativeToCard(panel, items)).toEqual(before);
  for (const item of items) {
    expect.soft(item.x - surface.x, `${part} content left inset`).toBeGreaterThanOrEqual(8);
    expect.soft(item.y - surface.y, `${part} content top inset`).toBeGreaterThanOrEqual(4);
    expect.soft(surface.x + surface.width - item.x - item.width, `${part} content right inset`).toBeGreaterThanOrEqual(8);
    expect.soft(surface.y + surface.height - item.y - item.height, `${part} content bottom inset`).toBeGreaterThanOrEqual(4);
  }
  expect(dismiss.x - surface.x - surface.width).toBeGreaterThanOrEqual(8);
  expect(surface.x - panel.x).toBeGreaterThanOrEqual(5);
  expect(surface.y - panel.y).toBeGreaterThanOrEqual(5);
  expect(panel.y + panel.height - surface.y - surface.height).toBeGreaterThanOrEqual(5);
  expect(await card.evaluate(element => element.scrollWidth)).toBe(await card.evaluate(element => element.clientWidth));
  await card.screenshot({ path: info.outputPath(`${part}-hover.png`) });
  await close.hover();
  await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
}

for (const language of ['ru', 'en'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    test(`keeps padded comment header hover surfaces inside the card in ${language} ${theme}`, async ({ page, design }, info) => {
      await page.addInitScript(({ language, theme }) => {
        if (window !== window.top) return;
        localStorage.setItem('helpra.ui.language', language);
        localStorage.setItem('helpra-design-ui-theme', theme);
      }, { language, theme });
      await page.goto(canvasUrl(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');

      const copy = labels[language];
      const draft = await openComment(page);
      await expectHeaderHover(draft, draft.getByRole('button', { name: copy.title, exact: true }), 'draft', copy.close, info);
      const id = await saveComment(page, draft, 'Check the hover area while reading the comment.');
      const thread = page.locator('.canvas-thread-popup');
      await expect(thread).toHaveAttribute('data-thread-id', id);
      const context = thread.getByRole('button', { name: copy.context, exact: true });
      await expectHeaderHover(thread, context, 'thread', copy.close, info);

      const close = thread.getByRole('button', { name: copy.close, exact: true });
      await close.press('Shift+Tab');
      await expect(context).toBeFocused();
      await expect(context).toHaveCSS('box-shadow', / 0px 0px 0px 1px$/);
      await close.click();
      await expect(thread).toHaveCount(0);
    });
  }
}
