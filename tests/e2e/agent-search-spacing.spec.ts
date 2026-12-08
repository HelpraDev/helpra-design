import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { z } from 'zod';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { alpha } from '../fixtures/t3code.js';
import { canvasUrl, openComment, saveComment, t3Target } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { expect, test } from './fixture.js';

test.use({ t3Enabled: true });

async function searchSpacing(popup: Locator) {
  return popup.evaluate(element => {
    const dialog = element.getBoundingClientRect();
    const bounds = (selector: string) => element.querySelector(selector)?.getBoundingClientRect();
    const input = element.querySelector('input[type="search"]');
    const row = bounds('[role="radio"]');
    const label = element.querySelector('.connection-picker-label, .agent-provider-tabs');
    if (!input || !row || !label) throw new Error('Missing search, first option or picker heading');
    const field = input.getBoundingClientRect();
    const heading = label.getBoundingClientRect();
    const icon = bounds('.helpra-search-field__icon');
    const dot = bounds('[role="radio"][aria-checked="true"] .connection-picker-dot');
    const refresh = bounds('.agent-picker-refresh');
    return {
      top: field.top - heading.bottom,
      fromTopEdge: field.top - dialog.top,
      right: dialog.right - field.right,
      bottom: row.top - field.bottom,
      left: field.left - dialog.left,
      height: field.height,
      fieldStartInset: field.left - row.left,
      fieldEndInset: row.right - field.right,
      iconFromLeft: icon && icon.left - dialog.left,
      headingTextFromLeft: heading.left + parseFloat(getComputedStyle(label).paddingLeft) - dialog.left,
      dotFromLeft: dot && dot.left - dialog.left,
      textFromLeft: field.left + parseFloat(getComputedStyle(input).paddingLeft) - dialog.left,
      refreshGap: refresh && refresh.left - field.right,
      refreshEndInset: refresh && row.right - refresh.right,
      refreshCenterOffset: refresh && (refresh.top + refresh.height / 2) - (field.top + field.height / 2),
    };
  });
}

async function capturePicker(popup: Locator, path: string, comment?: Locator) {
  if (!comment) {
    await popup.screenshot({ path, animations: 'disabled' });
    return;
  }
  const page = popup.page();
  const [dialog, card] = await Promise.all([popup.boundingBox(), comment.boundingBox()]);
  const viewport = page.viewportSize();
  if (!dialog || !card || !viewport) throw new Error('Missing comment picker capture bounds');
  const x = Math.max(0, Math.floor(Math.min(card.x, dialog.x) - 12));
  const y = Math.max(0, Math.floor(Math.min(card.y, dialog.y) - 12));
  const right = Math.min(viewport.width, Math.ceil(Math.max(card.x + card.width, dialog.x + dialog.width) + 12));
  const bottom = Math.min(viewport.height, Math.ceil(Math.max(card.y + card.height, dialog.y + dialog.height) + 12));
  await page.screenshot({ path, animations: 'disabled', clip: { x, y, width: right - x, height: bottom - y } });
}

const flatSpacing = { top: 8, bottom: 8, left: 10, right: 10, height: 30,
  fieldStartInset: 0, fieldEndInset: -10, iconFromLeft: 22, headingTextFromLeft: 22, dotFromLeft: 22 };
const groupedSpacing = { top: 8, bottom: 8, height: 30, fieldStartInset: 4, refreshGap: 4,
  refreshEndInset: -6, refreshCenterOffset: 0 };

for (const theme of ['dark', 'light'] as const) {
  test('spaces the agent search in the header and comment pickers in ' + theme, async ({ design, page }) => {
    await page.addInitScript(theme => {
      if (window !== window.top) return;
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', 'ru');
    }, theme);
    await page.route('**/api/working-copies/*/agent-targets', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const envelope = z.object({ ok: z.literal(true), data: scopedAgentTargetsSchema }).parse(await response.json());
      const source = envelope.data.targets.find(target => target.targetRef === 't3code:thread:' + alpha);
      if (!source) return route.fulfill({ response });
      const extra = Array.from({ length: 12 }, (_, index) => ({
        ...source, targetRef: 't3code:thread:fixture-extra-' + index, label: 'Макеты · Обсуждение ' + (index + 1),
      }));
      await route.fulfill({ response, json: { ...envelope, data: { ...envelope.data, targets: [...envelope.data.targets, ...extra] } } });
    });

    await page.goto(canvasUrl(design));
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const header = page.getByTestId('ide-status-indicator');
    await expect(header).toHaveAttribute('data-ide-status', 'detected');
    await header.click();
    const headerPicker = page.getByTestId('ide-picker-popover');
    await t3Target(headerPicker, alpha).click();

    async function inspect(popup: Locator, surface: 'header' | 'comment' | 'grouped', comment?: Locator) {
      const search = popup.getByRole('searchbox', { name: 'Найти тред' });
      const clear = popup.getByRole('button', { name: 'Очистить поиск' });
      const current = popup.getByRole('radio', { name: /^Текущий(?: · |$)/ });
      const rows = popup.getByRole('radio').and(popup.locator('button:not(.current-agent-choice)'));
      const first = rows.first();
      await expect(current).toBeVisible();
      await expect(rows).toHaveCount(14);
      await expect(first).toHaveAttribute('aria-checked', 'true');
      await first.hover();
      const popupBackground = await popup.evaluate(element => getComputedStyle(element).backgroundColor);
      await expect(search).not.toBeFocused();
      await expect(search).not.toHaveCSS('background-color', popupBackground);
      const expected = surface === 'grouped' ? groupedSpacing : flatSpacing;
      await expect.poll(() => searchSpacing(popup)).toMatchObject(expected);
      await expect(search).toHaveCSS('box-shadow', 'none');
      await expect(search).toHaveCSS('border-top-width', '0px');
      await expect(search).toHaveCSS('outline-style', 'none');
      await expect(clear).toHaveCount(0);

      const scratch = process.env.HELPRA_AGENT_SEARCH_SCREENSHOTS;
      const captureLightHeader = scratch && theme === 'light' && surface === 'header';
      const fieldBackground = await search.evaluate(element => getComputedStyle(element).backgroundColor);
      if (captureLightHeader) await capturePicker(popup, join(scratch, 'item-1792-search-light-idle.png'));

      await search.click();
      await expect(search).toBeFocused();
      const focusColor = await search.evaluate(element => {
        const probe = document.createElement('span');
        probe.hidden = true;
        probe.style.color = 'var(--field-focus-ring)';
        element.after(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(search).toHaveCSS('box-shadow', focusColor + ' 0px 0px 0px 1px inset');

      if (scratch) {
        console.log(theme, surface, { popupBackground, fieldBackground, focusColor, ...await searchSpacing(popup) });
        if (surface !== 'grouped') {
          const name = surface === 'header' ? 'item-1792-search' : 'item-1792-comment-picker';
          await capturePicker(popup, join(scratch, name + '-' + theme + '.png'), comment);
        }
      }

      await search.fill(alpha);
      await expect(rows).toHaveCount(1);
      await search.fill('Макеты');
      await expect(rows).toHaveCount(12);
      await expect(clear).toBeVisible();
      if (captureLightHeader) await capturePicker(popup, join(scratch, 'item-1792-search-light-filled.png'));
      await search.fill('несуществующий тред');
      await expect(popup.getByText('По запросу ничего не найдено.')).toBeVisible();
      await expect(rows).toHaveCount(0);
      await expect(current).toBeVisible();
      await clear.click();
      await expect(search).toHaveValue('');
      await expect(search).toBeFocused();
      await expect(rows).toHaveCount(14);
      await expect(first).toHaveAttribute('aria-checked', 'true');
      await expect.poll(() => searchSpacing(popup)).toMatchObject(expected);
      await expect(first).toBeInViewport();
      await first.hover();
      await page.mouse.wheel(0, 1000);
      await expect.poll(() => popup.getByRole('radiogroup').evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      await expect(rows.last()).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(popup).toBeHidden();
    }

    await inspect(headerPicker, 'header');
    const threadId = await saveComment(page, await openComment(page), 'Проверить отступы в списке агентов');
    await page.goto(canvasUrl(design) + '&threadId=' + threadId);
    const thread = page.locator('.canvas-thread-popup');
    await thread.locator('footer').getByRole('button', { name: 'Выбрать тред' }).click();
    await inspect(page.getByTestId('agent-target-picker'), 'comment', thread);

    await installHost(page, theme, 'ru', async () => { throw new Error('No comment delivery expected'); });
    await page.goto(canvasUrl(design));
    await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
    await page.getByTestId('approval-quick-rework-artboard-landing-desktop').click();
    await page.getByTestId('approval-quick-rework-popover').getByRole('button', { name: 'Выбрать тред' }).click();
    const grouped = page.getByTestId('agent-target-picker');
    const providers = grouped.getByRole('group', { name: 'Интеграция' });
    await expect(providers.getByRole('button')).toHaveCount(2);
    await expect(providers.getByRole('button', { name: 'T3 Code' })).toHaveAttribute('aria-pressed', 'true');
    await expect(providers.getByRole('button', { name: 'Desktop' })).toBeVisible();
    await expect(grouped.getByRole('button', { name: 'Обновить список' })).toBeVisible();
    await inspect(grouped, 'grouped');
  });
}
