import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { alpha } from '../fixtures/t3code.js';
import { canvasUrl, openComment, saveComment, t3Target } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { expect, test } from './fixture.js';

test.use({ t3Enabled: true, reducedMotion: 'reduce', deviceScaleFactor: 2, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

const staleTitleEnd = 'Конец названия адресата';
const longStaleTitle = 'Прежний адресат с длинным названием. '.repeat(15).slice(0, 509 - staleTitleEnd.length) + ' ' + staleTitleEnd;
const discoveryWarning = 'Не удалось проверить все чаты Orca.';
const bindingError = 'Не удалось выбрать адресата. Обновите список и попробуйте ещё раз.';

async function routeAgentTargets(page: Page, scenario: 'capture' | 'stale' | 'empty' | 'incomplete' | 'orca') {
  await page.route('**/api/working-copies/*/agent-targets', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const envelope = await response.json();
    const data = scopedAgentTargetsSchema.parse(envelope.data);
    const seed = data.targets.find(target => target.targetRef === 't3code:thread:' + alpha);
    if (!seed) return route.fulfill({ response });
    const topics = ['Навигация', 'Библиотека', 'Комментарии', 'Панель проекта', 'Редактор'];
    const extra = Array.from({ length: 20 }, (_, index) => ({
      ...seed,
      targetRef: 't3code:thread:review-' + (index + 1),
      label: topics[index % topics.length] + ' · Ревью ' + (index + 1),
      state: index % 4 === 0 ? 'busy' : seed.state,
    }));
    const targets = scenario === 'orca' ? extra.map((target, index) => ({
      ...target, providerId: 'orca', targetRef: 'orca_session_id:design-review-' + index,
    })) : scenario === 'capture' ? [...extra.slice(0, 7), ...data.targets, ...extra.slice(7)]
      : scenario === 'empty' ? [] : extra;
    const selection = scenario === 'stale' || scenario === 'incomplete' ? {
      selectedTarget: { providerId: seed.providerId, instanceId: seed.instanceId, targetRef: 't3code:thread:missing' },
      selectedLabel: scenario === 'incomplete'
        ? longStaleTitle
        : 'Прежний адресат со слишком длинным названием для одной строки',
      selectionState: 'stale',
    } : scenario === 'empty' ? {
      selectedTarget: null, selectionState: 'none',
      providers: [{ providerId: 't3code', state: 'no_threads', runtimeDetected: true }],
    } : scenario === 'orca' ? { selectedTarget: null, selectionState: 'none' } : {};
    const providers = scenario === 'orca' ? [{ providerId: 'orca', state: 'ready' }] : scenario === 'incomplete' ? [
      ...data.providers.filter(provider => provider.providerId !== 'orca'),
      { providerId: 'orca', state: 'discovery_failed' },
    ] : data.providers;
    await route.fulfill({ response, json: { ...envelope, data: { ...data, providers, ...selection, targets } } });
  });
}

async function expectFade(list: Locator, above: boolean, below: boolean, { hasFooter = true } = {}) {
  for (const [edge, visible] of [['above', above], ['below', below]] as const) {
    if (visible) await expect(list).toHaveAttribute('data-content-' + edge, '');
    else await expect(list).not.toHaveAttribute('data-content-' + edge);
  }
  await expect.poll(() => list.evaluate(node => {
    const edges = node.closest('.agent-picker-edges');
    if (!edges) return null;
    const style = getComputedStyle(node);
    return {
      lines: ['::before', '::after'].map(edge => getComputedStyle(edges, edge).opacity),
      fades: ['--helpra-fade-top', '--helpra-fade-bottom'].map(name => style.getPropertyValue(name).trim()),
    };
  })).toEqual({ lines: [Number(above), Number(below && hasFooter)].map(String), fades: [Number(above), Number(below)].map(String) });
  await expect(list).toHaveCSS('mask-image', /linear-gradient\(.*\), linear-gradient\(/);
}

function namedAgentRows(picker: Locator) {
  return picker.getByRole('radio').and(picker.locator('button:not(.current-agent-choice)'));
}

async function capture(popup: Locator, name: string) {
  const directory = process.env.HELPRA_AGENT_SCROLL_SCREENSHOTS;
  if (!directory) return;
  const page = popup.page();
  const card = await popup.boundingBox();
  const viewport = page.viewportSize();
  if (!card || !viewport) throw new Error('Missing picker capture bounds');
  const x = Math.max(0, Math.floor(card.x - 12));
  const y = Math.max(0, Math.floor(card.y - 12));
  const right = Math.min(viewport.width, Math.ceil(card.x + card.width + 12));
  const bottom = Math.min(viewport.height, Math.ceil(card.y + card.height + 12));
  await page.screenshot({ path: join(directory, name + '.png'), clip: { x, y, width: right - x, height: bottom - y }, animations: 'disabled' });
}

async function exercisePicker(popup: Locator, theme: string, comment: boolean) {
  const search = popup.getByRole('searchbox', { name: 'Найти тред' });
  const heading = popup.getByText('Агенты', { exact: true });
  const rows = popup.getByRole('radio');
  const selected = popup.getByRole('radio', { checked: true });
  const scroll = popup.locator('.agent-picker-scroll');
  await expect(popup.getByRole('button', { name: 'Связать по ID треда' })).toBeVisible();
  await expect(namedAgentRows(scroll)).toHaveCount(22);
  await expect(rows.first()).toHaveAccessibleName(/^Текущий(?: · |$)/);
  await expect(selected).toBeVisible();
  await expect(popup).toHaveCSS('overflow-y', 'clip');
  await expect(scroll).toHaveCSS('overflow-y', 'auto');
  await expect(scroll).toHaveCSS('scrollbar-gutter', 'stable');
  await expectFade(scroll, false, true);

  const [card, list, input, title, row] = await Promise.all([
    popup.boundingBox(), scroll.boundingBox(), search.boundingBox(), heading.boundingBox(), selected.boundingBox(),
  ]);
  if (!card || !list || !input || !title || !row) throw new Error('Missing picker bounds');
  expect(list.y).toBeGreaterThan(input.y + input.height);
  expect(list.x).toBeGreaterThan(card.x);
  expect(card.x + card.width - (list.x + list.width)).toBeGreaterThanOrEqual(8);
  expect(card.y + card.height - (list.y + list.height)).toBeGreaterThanOrEqual(8);
  const scrollbar = await scroll.evaluate(node => {
    if (!(node instanceof HTMLElement)) throw new Error('Missing list element');
    return {
      track: getComputedStyle(node, '::-webkit-scrollbar-track').backgroundColor,
      arrows: getComputedStyle(node, '::-webkit-scrollbar-button').display,
      thumb: getComputedStyle(node, '::-webkit-scrollbar-thumb').backgroundColor,
      gutter: node.offsetWidth - node.clientWidth,
      overflow: node.scrollHeight - node.clientHeight,
      position: node.scrollTop,
    };
  });
  expect(scrollbar).toMatchObject({ track: 'rgba(0, 0, 0, 0)', arrows: 'none', gutter: 6, position: 0 });
  expect(scrollbar.thumb).not.toBe('rgba(0, 0, 0, 0)');
  expect(scrollbar.overflow).toBeGreaterThan(0);
  expect(list.x + list.width - scrollbar.gutter - (row.x + row.width)).toBeCloseTo(4, 0);
  await heading.click();
  await expect(popup.page().getByRole('tooltip')).toHaveCount(0);
  if (!comment) await capture(popup, 'item-1808-scrollbar-' + theme + '-top');

  await scroll.evaluate(node => {
    const target = node.querySelector('[aria-checked="true"]');
    if (!target) throw new Error('Missing selected row');
    const offset = target.getBoundingClientRect().top - node.getBoundingClientRect().top;
    node.scrollTop = offset - node.clientHeight / 2 + 18;
  });
  await expectFade(scroll, true, true);
  expect(await heading.boundingBox()).toEqual(title);
  expect(await search.boundingBox()).toEqual(input);
  expect(await selected.boundingBox()).toMatchObject({ x: row.x, width: row.width });
  await expect(selected.locator('svg')).toBeInViewport();
  await capture(popup, (comment ? 'item-1808-target-picker-' : 'item-1808-scrollbar-') + theme);

  await selected.press('End');
  await expect(rows.last()).toBeFocused();
  await expectFade(scroll, true, false);
  await rows.last().press('ArrowDown');
  await expect(rows.first()).toBeFocused();
  await expectFade(scroll, false, true);
  await rows.first().press('ArrowUp');
  await expect(rows.last()).toBeFocused();
  await expect(rows.last()).toHaveCSS('outline-style', 'solid');
  await expectFade(scroll, true, false);

  await search.fill(alpha);
  await expect(namedAgentRows(scroll)).toHaveCount(1);
  await expect(rows.first()).toHaveAccessibleName(/^Текущий(?: · |$)/);
  await expectFade(scroll, false, false);
  expect((await selected.boundingBox())?.width).toBe(row.width);
  await search.clear();
  await expect(namedAgentRows(scroll)).toHaveCount(22);
  await expectFade(scroll, false, true);
  await popup.page().keyboard.press('Escape');
  await expect(popup).toBeHidden();
}

for (const theme of ['dark', 'light']) {
  test('keeps the header and comment agent scroll inset in ' + theme, async ({ design, page }) => {
    await page.addInitScript(theme => {
      if (window !== window.top) return;
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', 'ru');
    }, theme);
    await routeAgentTargets(page, 'capture');
    await page.goto(canvasUrl(design));
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
    const indicator = page.getByTestId('ide-status-indicator');
    const header = page.getByTestId('ide-picker-popover');
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    await indicator.click();
    await t3Target(header, alpha).click();
    await expect(t3Target(header, alpha)).toBeChecked();
    await page.keyboard.press('Escape');
    await indicator.click();
    await exercisePicker(header, theme, false);

    const id = await saveComment(page, await openComment(page), 'Проверить список обсуждений');
    await page.goto(canvasUrl(design) + '&threadId=' + id);
    const trigger = page.locator('.canvas-thread-popup footer').getByRole('button', { name: 'Выбрать тред' });
    await trigger.click();
    await exercisePicker(page.getByTestId('agent-target-picker'), theme, true);
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`keeps both fades and only the top scroll line without a footer in ${theme}`, async ({ design, page, browserName }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.addInitScript(theme => {
      if (window !== window.top) return;
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', 'ru');
    }, theme);
    await routeAgentTargets(page, 'orca');
    for (const surface of ['header', 'comment'] as const) {
      const popup = await openPickerSurface(page, canvasUrl(design), surface);
      const list = popup.getByRole('radiogroup');
      const search = popup.getByRole('searchbox', { name: 'Найти тред' });
      await expect(popup).toHaveAttribute('data-theme', theme);
      await expect(namedAgentRows(list)).toHaveCount(20);
      await expect(popup.getByText(/^(Выберите доступного агента|Choose a live agent)/)).toHaveCount(0);
      await expect(popup.getByText('Активный агент не найден')).toHaveCount(0);
      await expect(popup.getByRole('button', { name: 'Связать по ID треда' })).toHaveCount(0);
      await expect(popup.locator('footer, .agent-picker-status, [data-picker-status-details]')).toHaveCount(0);
      await expectFade(list, false, true, { hasFooter: false });
      expect(await list.evaluate(node => node.scrollTop)).toBe(0);
      await expect(popup).toHaveCSS('border-width', '0px');
      await popup.evaluate(async node => {
        await Promise.allSettled(node.getAnimations().map(animation => animation.finished));
      });

      const geometry = await list.evaluate(node => {
        const card = node.closest('[role="dialog"]');
        const edges = node.closest('.agent-picker-edges');
        if (!card || !edges || !(node instanceof HTMLElement)) throw new Error('Missing agent list layout');
        const { maskSize, transitionDuration } = getComputedStyle(node);
        const gutter = node.offsetWidth - node.clientWidth;
        const lines = ['::before', '::after'].map(edge => {
          const { height, transitionDuration, transitionTimingFunction, pointerEvents, backgroundColor } = getComputedStyle(edges, edge);
          return { height, transitionDuration, transitionTimingFunction, pointerEvents, backgroundColor };
        });
        return {
          maskSize, transitionDuration, lines, gutter,
          overlay: node.hasAttribute('data-overlay-scrollbar'),
          bottomGap: card.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom - parseFloat(getComputedStyle(card).paddingBottom),
          firefoxScrollbar: getComputedStyle(node).scrollbarColor,
        };
      });
      expect(geometry.bottomGap).toBeCloseTo(0);
      expect(geometry.maskSize).toBe(`100% 100%, ${geometry.overlay ? 12 : geometry.gutter}px 100%`);
      expect(geometry.transitionDuration).toBe('0.12s, 0.12s');
      for (const line of geometry.lines) {
        expect(line).toMatchObject({ height: '1px', transitionDuration: '0.12s', transitionTimingFunction: 'cubic-bezier(0.2, 0, 0, 1)', pointerEvents: 'none' });
        expect(line.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
      }
      if (browserName === 'firefox') expect(geometry.firefoxScrollbar).toMatch(/^(rgb|rgba|color)\(.+\) rgba\(0, 0, 0, 0\)$/);

      const pinnedSearch = await search.boundingBox();
      const pinnedList = await list.boundingBox();
      const pinnedCard = await popup.boundingBox();
      await list.evaluate(node => { node.scrollTop = 168; });
      await expectFade(list, true, true, { hasFooter: false });
      expect(await search.boundingBox()).toEqual(pinnedSearch);
      expect(await list.boundingBox()).toEqual(pinnedList);
      expect(await popup.boundingBox()).toEqual(pinnedCard);
      if (surface === 'header') await capture(popup, 'agents-clean-' + browserName + '-' + theme);
      await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
      await expectFade(list, true, false, { hasFooter: false });
      await search.fill('Ревью 20');
      await expect(namedAgentRows(list)).toHaveCount(1);
      await expectFade(list, false, false, { hasFooter: false });
      await page.keyboard.press('Escape');
    }
  });
}

async function expectFullyVisible(popup: Locator, element: Locator) {
  await expect(element).toBeInViewport({ ratio: 1 });
  const [card, item] = await Promise.all([popup.boundingBox(), element.boundingBox()]);
  if (!card || !item) throw new Error('Missing picker bounds');
  expect(item.y).toBeGreaterThanOrEqual(card.y);
  expect(item.y + item.height).toBeLessThanOrEqual(card.y + card.height);
}

async function rejectManualBinding(page: Page, waitForRejection?: () => Promise<void> | undefined) {
  await page.route('**/agent-targets/t3code/bind', async route => {
    await waitForRejection?.();
    await route.fulfill({ status: 503, json: { ok: false, error: { code: 'unavailable', message: 'Fixture bind failed' } } });
  });
}

async function openApprovalPicker(page: Page, url: string, theme: 'dark' | 'light' = 'dark') {
  await installHost(page, theme, 'ru', async () => { throw new Error('No comment delivery expected'); });
  await page.goto(url);
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  await page.getByTestId('approval-quick-rework-artboard-landing-desktop').click();
  await page.getByTestId('approval-quick-rework-popover').getByRole('button', { name: 'Выбрать тред' }).click();
  const popup = page.getByTestId('agent-target-picker');
  await popup.getByRole('button', { name: 'T3 Code', exact: true }).click();
  return popup;
}

async function openPickerSurface(page: Page, url: string, surface: 'header' | 'comment' | 'grouped') {
  if (surface === 'grouped') return openApprovalPicker(page, url);
  await page.goto(url);
  if (surface === 'header') {
    const indicator = page.getByTestId('ide-status-indicator');
    await expect(indicator).toHaveAttribute('data-ide-status', 'detected');
    await indicator.click();
    return page.getByTestId('ide-picker-popover');
  }
  const id = await saveComment(page, await openComment(page), 'Проверка списка на маленьком экране');
  await page.goto(url + '&threadId=' + id);
  await page.locator('.canvas-thread-popup footer').getByRole('button', { name: 'Выбрать тред' }).click();
  return page.getByTestId('agent-target-picker');
}

for (const { width, height, surface } of [
  { width: 568, height: 320, surface: 'comment' },
  { width: 375, height: 320, surface: 'grouped' },
  { width: 320, height: 210, surface: 'empty header' },
  { width: 320, height: 250, surface: 'header' },
  { width: 375, height: 320, surface: 'comment' },
] as const) {
  test(`keeps ${surface} binding controls and feedback reachable at ${width}×${height}`, async ({ design, page }) => {
    const empty = surface === 'empty header';
    const incomplete = surface === 'header' || (surface === 'comment' && width === 375);
    await routeAgentTargets(page, empty ? 'empty' : incomplete ? 'incomplete' : 'stale');
    await rejectManualBinding(page);
    const popup = await openPickerSurface(page, canvasUrl(design), surface === 'empty header' ? 'header' : surface);
    await expect(namedAgentRows(popup)).toHaveCount(empty ? 0 : 20);
    await popup.getByRole('button', { name: 'Связать по ID треда' }).click();
    await page.setViewportSize({ width, height });
    const threadId = popup.getByRole('textbox', { name: 'ID треда T3 Code' });
    const submit = popup.getByRole('button', { name: 'Связать проект' });
    await threadId.fill('missing-thread');
    await submit.click();
    const error = popup.getByText(bindingError);
    await expectFullyVisible(popup, error);
    await expectFullyVisible(popup, submit);
    await expectFullyVisible(popup, threadId);
    await expect(popup).toHaveCSS('overflow-y', 'clip');
    await expect.poll(() => popup.evaluate(node => {
      node.scrollTop = 1_000_000;
      return { scrollTop: node.scrollTop, fits: node.scrollHeight <= node.clientHeight + 1 };
    })).toEqual({ scrollTop: 0, fits: true });
    if (empty) {
      const back = popup.getByRole('button', { name: 'Назад к списку' });
      await expectFullyVisible(popup, back);
      await back.press('Enter');
      await expect(error).toHaveCount(0);
      await expectFullyVisible(popup, popup.getByText('Агенты', { exact: true }));
      const current = popup.getByRole('radio', { name: 'Текущий', exact: true });
      await expectFullyVisible(popup, current);
      await expect(current).toBeFocused();
      const noAgents = popup.getByText('Нет доступных агентов', { exact: true });
      const noThreads = popup.getByText('Нет доступных тредов', { exact: true });
      await expectFullyVisible(popup, noAgents);
      await expectFullyVisible(popup, noThreads);
      const [first, second] = await Promise.all([noAgents.boundingBox(), noThreads.boundingBox()]);
      if (!first || !second) throw new Error('Missing empty state status bounds');
      expect(first.y + first.height).toBeLessThanOrEqual(second.y);
      return;
    }
    if (surface !== 'grouped') await expectFullyVisible(popup, popup.getByText('Агенты', { exact: true }));
    if (incomplete) await expectFullyVisible(popup, popup.getByText(discoveryWarning, { exact: true }));
    await expectFullyVisible(popup, popup.getByRole('searchbox'));
    const list = popup.getByRole('radiogroup');
    const last = list.getByRole('radio').last();
    await list.getByRole('radio').first().press('End');
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 0.95 });
    await expectFade(list, true, false);
    await expectFullyVisible(popup, popup.getByRole('searchbox'));
    await expectFullyVisible(popup, error);
  });
}

for (const [surface, width, height, discovery] of [
  ['grouped', 320, 210, 'stale'], ['grouped', 320, 230, 'incomplete'], ['grouped', 375, 210, 'incomplete'],
  ['header', 320, 210, 'incomplete'],
] as const) {
  test(`keeps ${surface} binding separate from the agent list at ${width}×${height}`, async ({ design, page }) => {
    await routeAgentTargets(page, discovery);
    await rejectManualBinding(page);
    const popup = await openPickerSurface(page, canvasUrl(design), surface);
    if (surface === 'grouped') {
      const tabs = popup.getByRole('group', { name: 'Интеграция' }).getByRole('button');
      if (discovery === 'stale') await expect(tabs).toHaveCount(2);
      else await expect(tabs.filter({ hasText: /^Orca$/ })).toBeVisible();
    }
    await expect(namedAgentRows(popup)).toHaveCount(20);
    await popup.getByRole('button', { name: 'Связать по ID треда' }).click();
    const threadId = popup.getByRole('textbox', { name: 'ID треда T3 Code' });
    const submit = popup.getByRole('button', { name: 'Связать проект' });
    await threadId.fill('missing-thread');
    const error = popup.getByText(bindingError);
    if (height === 210) {
      await submit.click();
      await expect(error).toBeVisible();
      await page.setViewportSize({ width, height });
    } else {
      await page.setViewportSize({ width, height });
      await submit.click();
    }
    await expect(threadId).toHaveValue('missing-thread');
    const back = popup.getByRole('button', { name: 'Назад к списку' });
    await expect(back).toBeVisible();
    for (const element of [threadId, submit, back, error]) await expectFullyVisible(popup, element);
    await back.click({ trial: true });
    await threadId.click({ trial: true });
    await submit.click({ trial: true });
    await expect(popup.getByRole('radio', { includeHidden: true })).toHaveCount(0);
    await expect(popup.getByRole('searchbox', { includeHidden: true })).toHaveCount(0);
    await back.focus();
    await page.keyboard.press('Tab');
    await expect(threadId).toBeFocused();
    await page.keyboard.press('End');
    await expect(threadId).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(back).toBeFocused();
    await page.keyboard.press('Enter');

    const list = popup.getByRole('radiogroup');
    const rows = list.getByRole('radio');
    await expect(namedAgentRows(list)).toHaveCount(20);
    await expect(rows.first()).toBeFocused();
    await expect.poll(() => list.evaluate(node => node.clientHeight)).toBeGreaterThanOrEqual(surface === 'grouped' ? 56 : 38);
    await expect(rows.first()).toBeInViewport({ ratio: 0.9 });
    await rows.first().press('End');
    await expect(rows.last()).toBeFocused();
    await expect(rows.last()).toBeInViewport({ ratio: 0.98 });
    await expectFullyVisible(popup, popup.getByRole('searchbox'));
    await expect(popup).toHaveCSS('overflow-y', 'clip');
    await expectFade(list, true, false);
  });
}

async function openBindingForm(popup: Locator) {
  await popup.getByRole('button', { name: 'Связать по ID треда' }).click();
  const input = popup.getByRole('textbox', { name: 'ID треда T3 Code' });
  await input.fill('missing-thread');
  return {
    input, submit: popup.getByRole('button', { name: 'Связать проект' }),
    back: popup.getByRole('button', { name: 'Назад к списку' }), error: popup.getByText(bindingError),
  };
}

function deferredRejection() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

for (const surface of ['grouped', 'header'] as const) {
  test(`keeps ${surface} rows usable when a rejected bind returns after Back`, async ({ design, page }) => {
    const rejection = deferredRejection();
    let hold = surface === 'grouped';
    await routeAgentTargets(page, surface === 'grouped' ? 'stale' : 'incomplete');
    await rejectManualBinding(page, () => hold ? rejection.pending : undefined);
    try {
      const popup = await openPickerSurface(page, canvasUrl(design), surface);
      await expect(namedAgentRows(popup)).toHaveCount(20);
      await page.setViewportSize({ width: 320, height: 210 });
      const { submit, back, error } = await openBindingForm(popup);
      if (surface === 'header') {
        await submit.click();
        await expect(back).toBeVisible();
        await expectFullyVisible(popup, error);
        hold = true;
      }
      await submit.click();
      await expect(submit).toBeDisabled();
      await back.click();
      const rows = popup.getByRole('radio');
      await expect(namedAgentRows(popup)).toHaveCount(20);
      const rejected = page.waitForResponse(response => response.url().endsWith('/t3code/bind') && response.status() === 503);
      rejection.release();
      await rejected;
      await expect(rows.first()).toBeEnabled();
      await expect(error).toHaveCount(0);
      const list = popup.getByRole('radiogroup');
      await expect.poll(() => list.evaluate(node => node.clientHeight)).toBeGreaterThanOrEqual(surface === 'grouped' ? 56 : 38);
      await rows.first().press('End');
      await expect(rows.last()).toBeFocused();
      await expect(rows.last()).toBeInViewport({ ratio: 0.9 });

      await openBindingForm(popup);
      await submit.click();
      await expectFullyVisible(popup, error);
    } finally {
      rejection.release();
    }
  });
}

for (const surface of ['grouped', 'header', 'comment'] as const) {
  test(`keeps ${surface} bind failure visible with zero search results at 320×210`, async ({ design, page }) => {
    await routeAgentTargets(page, surface === 'grouped' ? 'stale' : 'incomplete');
    await rejectManualBinding(page);
    const popup = await openPickerSurface(page, canvasUrl(design), surface);
    await expect(namedAgentRows(popup)).toHaveCount(20);
    await page.setViewportSize({ width: 320, height: 210 });
    const search = popup.getByRole('searchbox');
    const query = 'нет-такого-треда';
    const empty = popup.getByText('По запросу ничего не найдено.', { exact: true });
    await search.fill(query);
    await expect(empty).toBeVisible();
    await expect(namedAgentRows(popup)).toHaveCount(0);
    const { input, submit, error, back } = await openBindingForm(popup);
    await submit.click();
    await expect(back).toBeVisible();
    for (const element of [input, submit, error, back]) await expectFullyVisible(popup, element);
    await expect(search).toHaveCount(0);
    await back.press('Enter');
    await expect(search).toHaveValue(query);
    await expect(search).toBeFocused();
    await expectFullyVisible(popup, empty);
    await expect(error).toHaveCount(0);
  });
}

test('restores keyboard focus to the compact binding ID after rejection', async ({ design, page }) => {
  let rejection = deferredRejection();
  await routeAgentTargets(page, 'stale');
  await rejectManualBinding(page, () => rejection.pending);
  try {
    const popup = await openPickerSurface(page, canvasUrl(design), 'grouped');
    await page.setViewportSize({ width: 320, height: 210 });
    const { input, submit, error, back } = await openBindingForm(popup);
    await expect(back).toBeVisible();
    await input.focus();
    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(submit).toBeDisabled();
    rejection.release();
    await expectFullyVisible(popup, error);
    await expect(input).toBeFocused();
    await expectFullyVisible(popup, input);
    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();

    rejection = deferredRejection();
    await page.keyboard.press('Enter');
    await expect(submit).toBeDisabled();
    await back.focus();
    rejection.release();
    await expectFullyVisible(popup, error);
    await expect(back).toBeFocused();
  } finally {
    rejection.release();
  }
});

async function touchScrollDetails(region: Locator) {
  const page = region.page();
  const box = await region.boundingBox();
  if (!box) throw new Error('Missing scroll bounds');
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height - 20);
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (const distance of [20, 50, 90]) {
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance }] });
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await session.detach();
  }
}

test.describe('status details', () => {
  test.use({ hasTouch: true });
  for (const theme of ['dark', 'light'] as const) {
    for (const surface of ['header', 'comment', 'grouped'] as const) {
      test(`makes the full discovery status readable in ${theme} ${surface} at 320×250`, async ({ design, page }) => {
        await page.addInitScript(theme => {
          if (window !== window.top) return;
          localStorage.setItem('helpra-design-ui-theme', theme);
          localStorage.setItem('helpra.ui.language', 'ru');
        }, theme);
        await routeAgentTargets(page, 'incomplete');
        const url = canvasUrl(design);
        const popup = page.getByTestId(surface === 'header' ? 'ide-picker-popover' : 'agent-target-picker');
        if (surface === 'grouped') {
          await openApprovalPicker(page, url, theme);
        } else {
          await page.goto(url);
          if (surface === 'header') {
            await page.getByTestId('ide-status-indicator').click();
          } else {
            const id = await saveComment(page, await openComment(page), 'Проверить подробности статуса');
            await page.goto(url + '&threadId=' + id);
            await page.locator('.canvas-thread-popup footer').getByRole('button', { name: 'Выбрать тред' }).click();
          }
        }
        await page.setViewportSize({ width: 320, height: 250 });
        await expect(popup).toHaveAttribute('data-theme', theme);
        const warning = popup.getByText(discoveryWarning, { exact: true });
        await expectFullyVisible(popup, warning);
        expect(await warning.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        const details = popup.getByRole('button', { name: 'Подробности статуса' });
        await expectFullyVisible(popup, details);
        const region = popup.getByRole('region', { name: 'Подробности статуса' });
        const back = popup.getByRole('button', { name: 'Назад к списку' });
        for (const input of ['keyboard', 'pointer', 'touch']) {
          if (input === 'keyboard') await details.press('Enter');
          else if (input === 'pointer') await details.click();
          else await details.tap();
          await expect(region).toBeFocused();
          await expectFullyVisible(popup, region);
          await expectFullyVisible(popup, back);
          await expect(region.getByText(longStaleTitle + ' · Адресат недоступен', { exact: true })).toBeAttached();
          await expect(region.getByText(discoveryWarning, { exact: true })).toBeInViewport({ ratio: 1 });
          await expect.poll(() => region.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(0);
          if (input === 'keyboard') await page.keyboard.press('PageDown');
          else if (input === 'pointer') {
            await region.hover();
            await page.mouse.wheel(0, 90);
          } else await touchScrollDetails(region);
          await expect.poll(() => region.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
          await page.keyboard.press('End');
          await expect.poll(() => region.evaluate((node, tail) => {
            const text = [...node.querySelectorAll('p')].find(paragraph => paragraph.textContent?.includes(tail))?.firstChild;
            if (!text?.textContent) return false;
            const start = text.textContent.indexOf(tail);
            const range = document.createRange();
            range.setStart(text, start);
            range.setEnd(text, text.textContent.length);
            const bounds = node.getBoundingClientRect();
            return [...range.getClientRects()].every(rect => rect.top >= bounds.top && rect.bottom <= bounds.bottom);
          }, staleTitleEnd)).toBe(true);
          await back.press('Enter');
          await expect(details).toBeFocused();
          await expectFullyVisible(popup, warning);
          await expect(namedAgentRows(popup)).toHaveCount(20);
        }
      });
    }
  }
});

test.describe('fractional scroll geometry', () => {
  test.use({ deviceScaleFactor: 1 });
  test('removes the bottom fade at the true fractional scroll limit at 150% zoom', async ({ design, page }) => {
    await routeAgentTargets(page, 'stale');
    await page.goto(canvasUrl(design));
    await page.addStyleTag({ content: 'body { zoom: 1.5; }' });
    await page.getByTestId('ide-status-indicator').click();
    const list = page.getByTestId('ide-picker-popover').getByRole('radiogroup');
    await expect(namedAgentRows(list)).toHaveCount(20);
    await expectFade(list, false, true);
    const metrics = await list.evaluate(node => {
      // Force a fractional viewport for which integer CSSOM dimensions misreport the end.
      const rows = node.firstElementChild;
      if (!(rows instanceof HTMLElement)) throw new Error('Missing intrinsic list content');
      const samples = [];
      const fractions = [0, 0.2, 0.4, 0.6, 0.8];
      const height = node.clientHeight - 40;
      for (const padding of fractions) {
        rows.style.paddingBlockEnd = padding + 'px';
        for (const fraction of fractions) {
          node.style.maxHeight = `${height + fraction}px`;
          node.scrollTop = node.scrollHeight;
          const sample = [node.scrollHeight, node.clientHeight, node.scrollTop] as const;
          samples.push(sample);
          if (sample[0] - sample[1] - sample[2] > 0.5) return { roundingCase: sample };
        }
      }
      return { samples };
    });
    expect(metrics).toHaveProperty('roundingCase');
    await expectFade(list, true, false);
    await expect(list.getByRole('radio').last()).toBeInViewport({ ratio: 0.98 });
  });
});
