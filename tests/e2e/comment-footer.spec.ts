import type { Locator, Page, TestInfo } from '@playwright/test';
import { botChats, botName, multiOrcaFixture } from '../fixtures/multi-orca.js';
import { electron } from '../service/agent-harness.js';
import { canvasUrl, openComment } from './agent-delivery-steps.js';
import { test } from './comment-browser-test.js';
import { expect } from './fixture.js';

const orca = multiOrcaFixture('bot');
test.use({ userAgent: electron, orcaCommand: async ({}, use) => { await use(orca.run); } });

const labels = {
  ru: { current: 'Текущий', choose: 'Выбрать тред', disconnected: 'Нет подключения', send: 'Отправить', leave: 'Оставить комментарий' },
  en: { current: 'Current', choose: 'Choose thread', disconnected: 'Not connected', send: 'Send', leave: 'Leave comment' },
};

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error('Expected visible bounds for ' + locator);
  return bounds;
}

async function expectSingleRow(card: Locator, minimumControls: number) {
  const footer = card.locator('.comment-composer-footer');
  const controls = footer.locator('button:visible');
  await expect(footer).toHaveCSS('flex-wrap', 'nowrap');
  await expect(footer.locator('[title]')).toHaveCount(0);
  const elements = await controls.all();
  expect(elements.length).toBeGreaterThanOrEqual(minimumControls);
  const row = (await Promise.all(elements.map(box))).sort((first, second) => first.x - second.x);
  const cardBounds = await box(card);
  const [first] = row;
  if (!first) throw new Error('No footer controls');
  let right = cardBounds.x;
  for (const control of row) {
    expect(control.y + control.height / 2).toBeCloseTo(first.y + first.height / 2, 0);
    expect(control.x).toBeGreaterThanOrEqual(right - 0.1);
    right = control.x + control.width;
    expect(control.y).toBeGreaterThanOrEqual(cardBounds.y);
    expect(control.y + control.height).toBeLessThanOrEqual(cardBounds.y + cardBounds.height + 0.1);
  }
  expect(right).toBeLessThanOrEqual(cardBounds.x + cardBounds.width);
  for (const surface of [footer, card]) {
    expect(await surface.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  }
}

async function capture(page: Page, info: TestInfo, name: string, card: Locator, overlay?: Locator) {
  const bounds = await box(card);
  const extra = overlay ? await box(overlay) : bounds;
  const x = Math.max(0, Math.floor(Math.min(bounds.x, extra.x) - 16));
  const y = Math.max(0, Math.floor(Math.min(bounds.y, extra.y) - 16));
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing viewport');
  await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled', clip: {
    x, y, width: Math.min(viewport.width, Math.ceil(Math.max(bounds.x + bounds.width, extra.x + extra.width) + 16)) - x,
    height: Math.min(viewport.height, Math.ceil(Math.max(bounds.y + bounds.height, extra.y + extra.height) + 16)) - y,
  } });
}

async function expectPopupSurface(picker: Locator, theme: 'dark' | 'light') {
  await expect(picker).toHaveAttribute('data-theme', theme);
  await expect(picker).toHaveCSS('position', 'fixed');
  await expect(picker).toHaveCSS('scrollbar-gutter', 'stable');
  expect(await picker.evaluate(element => ({
    portaled: !element.closest('.comment-popup'),
    topLayer: element.matches(':popover-open'),
    fits: element.getBoundingClientRect().top >= 0 && element.getBoundingClientRect().left >= 0 &&
      element.getBoundingClientRect().bottom <= innerHeight && element.getBoundingClientRect().right <= innerWidth,
    horizontalOverflow: element.scrollWidth - element.clientWidth,
    scrollbarArrows: getComputedStyle(element, '::-webkit-scrollbar-button').display,
  }))).toEqual({ portaled: true, topLayer: true, fits: true, horizontalOverflow: 0, scrollbarArrows: 'none' });
  const style = await picker.evaluate(element => {
    const computed = getComputedStyle(element);
    const lift = document.createElement('span');
    lift.style.boxShadow = 'var(--shadow-lift)';
    element.append(lift);
    const canonicalShadow = getComputedStyle(lift).boxShadow;
    lift.remove();
    return {
      borders: [computed.borderTopWidth, computed.borderRightWidth, computed.borderBottomWidth, computed.borderLeftWidth],
      shadow: computed.boxShadow, canonicalShadow,
    };
  });
  expect(style.borders).toEqual(Array(4).fill('0px'));
  expect(style.shadow).toBe(style.canonicalShadow);
  expect(style.shadow).not.toMatch(/none|inset/);
}

async function expectDot(page: Page, card: Locator, label: string, target: string, connected: boolean) {
  const trigger = card.locator('.comment-composer-footer').getByRole('button', { name: label });
  const dot = trigger.locator(connected ? '.service-dot.detected' : '.service-dot.offline');
  expect(await trigger.evaluate(element =>
    element.parentElement?.nextElementSibling?.matches('button[type=submit], .comment-pool-split'))).toBe(true);
  await expect(trigger).toHaveText('');
  await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(trigger).toHaveAttribute('data-tooltip', target);
  await expect(dot).toHaveCSS('width', '8px');
  const token = connected ? '--editor-success' : '--red';
  await expect(dot).toHaveCSS('background-color', await dot.evaluate((element, tokenName) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(' + tokenName + ')';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, token));
  await trigger.hover();
  await expect(page.getByRole('tooltip')).toHaveText(target);
  return trigger;
}

test('both footers stay in one row when attachment and moderation actions are unavailable', async ({ design, page }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId,
    homeOpen: false, openSecond: false, libraryOpen: false });
  const excluded = ['design_upload_review_attachment', 'design_set_comment_status', 'design_delete_comment'];
  await page.route('**/api/identity', async route => {
    const response = await route.fetch();
    const envelope = await response.json();
    envelope.data.operations = envelope.data.operations.filter((name: string) => !excluded.includes(name));
    await route.fulfill({ response, json: envelope });
  });
  await page.goto(canvasUrl(design));
  const draft = await openComment(page);
  await expect(draft.locator('.comment-composer-footer button')).toHaveCount(2);
  await expectSingleRow(draft, 2);
  await draft.getByRole('textbox').fill('A plain comment');
  await draft.locator('button[type=submit]').click();
  const thread = page.locator('.canvas-thread-popup');
  await expect(thread.locator('.comment-composer-footer button')).toHaveCount(2);
  await expectSingleRow(thread, 2);
});

const attachImage = (card: Locator) => card.locator('input[type=file]').setInputFiles({
  name: 'reference.png', mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64'),
});

async function submitWithPendingCheck(page: Page, card: Locator, operation: string, minimumControls: number) {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const path = '**/api/operations/' + operation;
  await page.route(path, async route => { await gate; await route.continue(); }, { times: 1 });
  const saved = page.waitForResponse(path);
  const submit = card.locator('button[type=submit]');
  try {
    await submit.click();
    await expect(card.locator('form[data-review-composer]')).toHaveAttribute('aria-busy', 'true');
    await expect(submit).toBeDisabled();
    await expect(card.locator('.comment-delivery-actions .agent-delivery-picker > button')).toBeDisabled();
    await expectSingleRow(card, minimumControls);
  } finally {
    release();
  }
  expect((await saved).ok()).toBe(true);
}

for (const theme of ['dark', 'light'] as const) {
  for (const locale of ['ru', 'en'] as const) {
    for (const connected of [true, false]) {
      test(`single-row comment footers in ${theme} ${locale}, ${connected ? 'connected' : 'disconnected'}`, async ({ design, page }, info) => {
        Object.assign(orca.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId,
          homeOpen: connected, openSecond: connected, libraryOpen: connected });
        orca.sent.length = 0;
        const names = labels[locale];
        const prefix = `${theme}-${locale}-${connected ? 'connected' : 'offline'}`;
        await page.addInitScript(({ theme, locale }) => {
          if (window !== window.top) return;
          localStorage.setItem('helpra-design-ui-theme', theme);
          localStorage.setItem('helpra.ui.language', locale);
        }, { theme, locale });
        await page.goto(canvasUrl(design));
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const draft = await openComment(page);
        const thread = page.locator('.canvas-thread-popup');
        const picker = page.getByTestId('agent-target-picker');

        async function checkCard(card: Locator, kind: 'draft' | 'reply', target: string, next?: RegExp) {
          const minimumControls = kind === 'draft' ? (connected ? 4 : 3) : (connected ? 7 : 5);
          const submit = card.locator('button[type=submit]');
          await expect(submit).toBeDisabled();
          if (connected) await expect(submit).toHaveAccessibleName(names.send);
          await expectSingleRow(card, minimumControls);
          const dot = await expectDot(page, card, names.choose, connected ? target : names.disconnected, connected);
          const name = prefix + '-' + kind;
          await capture(page, info, name + '-tooltip', card, page.getByRole('tooltip'));
          await dot.click();
          await expect(dot).toHaveAttribute('aria-expanded', 'true');
          await expectPopupSurface(picker, theme);
          const group = picker.getByRole('radiogroup', { name: locale === 'ru' ? 'Агенты' : 'Agents', exact: true });
          await expect(picker.getByRole('radiogroup')).toHaveCount(1);
          await expect(picker.locator('select, [title]')).toHaveCount(0);
          const selected = !connected ? names.current : kind === 'draft'
            ? names.current + ' · ' + botName + ' · Navigation review' : target;
          await expect(group.getByRole('radio', { name: selected, exact: true, checked: true })).toBeVisible();
          if (!connected) await expect(group.getByRole('radio')).toHaveCount(1);
          await picker.focus();
          await expect(page.getByRole('tooltip')).toHaveCount(0);
          await capture(page, info, name + '-picker', card, picker);
          await page.keyboard.press('Escape');
          await expect(picker).toBeHidden();
          await expect(dot).toHaveAttribute('aria-expanded', 'false');
          await expect(dot).toBeFocused();
          await expect(card).toBeVisible();
          await expect(page.getByRole('button', { name: names.leave, exact: true })).toHaveAttribute('aria-pressed', 'true');

          if (next) {
            await dot.click();
            const option = picker.getByRole('radio', { name: next });
            await expect(option).toHaveAttribute('aria-checked', 'false');
            await option.click();
            await expect(picker).toBeHidden();
            await expect(dot).toHaveAttribute('data-tooltip', next);
          }

          await card.getByRole('textbox').fill(kind === 'draft' ? 'Check navigation labels' : 'The updated labels are ready');
          await expectSingleRow(card, minimumControls);
          await attachImage(card);
          await expect(card.getByAltText('reference.png', { exact: true })).toBeVisible();
          await expectSingleRow(card, minimumControls);
          await capture(page, info, name + '-attachment', card);

          const viewport = page.viewportSize();
          if (!viewport) throw new Error('Missing viewport');
          await page.setViewportSize({ width: 320, height: viewport.height });
          await expectSingleRow(card, minimumControls);
          if (connected) await expect(submit).toHaveAccessibleName(names.send);
          await page.setViewportSize(viewport);
          await submitWithPendingCheck(page, card, kind === 'draft' ? 'design_create_comment' : 'design_reply_comment', minimumControls);
        }

        await checkCard(draft, 'draft', `Orca · ${botName} · Navigation review`, connected ? /Checkout review/ : undefined);
        await expect(thread).toContainText('Check navigation labels');
        await checkCard(thread, 'reply', `Orca · ${botName} · Checkout review`, connected ? /Library review/ : undefined);
        await expect(thread).toContainText('The updated labels are ready');
        if (connected) {
          await expect.poll(() => orca.sent.map(({ args }) => args[args.indexOf('--chat') + 1]))
            .toEqual([botChats[1]?.id, botChats[2]?.id]);
        } else {
          expect(orca.sent).toHaveLength(0);
        }
      });
    }
  }
}
