import type { Locator, Page } from '@playwright/test';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agentDeliveryStatusesSchema, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { orcaBrowserContextHeader, orcaCurrentDeliveryHeader, orcaPageEnrollmentHeader, orcaPageProofHeader, orcaPageProofRejected,
  orcaPageProofSchema, stripOrcaTabMarker, orcaTabMarkerParam } from '../../src/contracts/orca-browser-context.js';
import { canvasTaskPath } from '../../src/contracts/canvas-task.js';
import { orcaCurrentTopologyTimeoutMs } from '../../src/shared/orca-discovery-budget.js';
import { designer, frontend, orcaBotHomesFixture, pd } from '../fixtures/orca-bot-homes.js';
import { addCommentToPool, canvasUrl, openComment, saveComment } from './agent-delivery-steps.js';
import { expect, test } from './fixture.js';
import { contextSchema } from './schemas.js';

const orca = orcaBotHomesFixture();
test.use({
  userAgent: 'Mozilla/5.0 Chrome/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
});

test.afterEach(() => {
  orca.documents.clear();
  Object.assign(orca.state, { designerScoped: false, designerHomeOnly: false, designerActive: false, pdActive: false,
    pdTabActive: false, pdActiveChat: '', worktreeFocus: undefined });
});

for (const theme of ['dark', 'light'] as const) {
  test(`Orca keeps a clean share link and restores the tab marker through SPA history in ${theme}`, async ({ page, design }) => {
    Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, designerHomeOnly: true });
    attachPage(pd, page);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: design.controlOrigin });
    await page.addInitScript(theme => {
      if (window !== window.top) return;
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', 'ru');
    }, theme);
    const deepLink = new URL(canvasUrl(design) + '&extra=one&extra=two#anchor');
    await page.goto(deepLink.href);
    const indicator = page.getByTestId('ide-status-indicator');
    const picker = page.getByTestId('ide-picker-popover');
    const current = picker.getByRole('radio', { name: 'Текущий · ' + pd, exact: true });
    await indicator.click();
    await expect(current).toBeChecked();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const preview = page.frameLocator('article.artboard.active [data-preview-layer="current"]:not([data-preview-entering]) iframe');
    await expect(preview.getByRole('button', { name: 'Start your workspace', exact: true })).toBeVisible();
    const screenshotDir = process.env.DESIGN_ORCA_TAB_SCREENSHOTS;
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `current-agent-${theme}.png`), animations: 'disabled' });
    await indicator.click();

    const original = new URL(page.url());
    const marker = original.searchParams.get(orcaTabMarkerParam);
    expect(marker).toBeTruthy();
    expect(original.searchParams.getAll('extra')).toEqual(['one', 'two']);
    expect(original.hash).toBe('#anchor');

    await page.locator('.canvas-breadcrumb-trigger').click();
    await page.getByTestId('canvas-nav-panel').locator('.canvas-nav-page-row').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Скопировать ссылку', exact: true }).click();
    const shared = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    expect(shared.searchParams.has(orcaTabMarkerParam)).toBe(false);
    expect(shared.searchParams.get('workingCopyId')).toBe(design.workingCopyId);
    expect(shared.searchParams.get('pageId')).toBe('page-landing');

    await page.locator('.project-menu-toggle').click();
    await page.locator('.project-menu').getByRole('button', { name: 'Client app', exact: true }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get('canvasId')).toBe('canvas-app');
    expect(new URL(page.url()).searchParams.get(orcaTabMarkerParam)).toBe(marker);

    const historyBefore = await page.evaluate(() => history.length);
    await page.locator('header .brand-home').click();
    await expect(page.locator('.home-page')).toBeVisible();
    expect(new URL(page.url()).searchParams.has(orcaTabMarkerParam)).toBe(false);
    await page.locator('.project-row-main').first().click();
    await expect(indicator).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get(orcaTabMarkerParam)).toBe(marker);
    await page.goBack();
    await expect(page.locator('.home-page')).toBeVisible();
    await page.goBack();
    await expect(indicator).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get(orcaTabMarkerParam)).toBe(marker);
    expect(new URL(page.url()).hash).toBe('#anchor');
    await page.goForward();
    await expect(page.locator('.home-page')).toBeVisible();
    await page.goForward();
    await expect(indicator).toBeVisible();
    expect(await page.evaluate(() => history.length)).toBe(historyBefore + 2);
    await indicator.click();
    await expect(current).toBeChecked();
  });
}

function attachPage(bot: string, page: Page) {
  orca.bindPage(bot, () => page.url(), undefined, () => page.title());
}

async function useLegacyFocus(page: Page) {
  // The old editor did not start an enrollment poll. Keep Electron in HTTP so the service still uses legacy focus.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: navigator.userAgent.replace(/\bElectron\/[\d.]+\b/i, '') });
  });
  await page.route('**/api/**', route => {
    const headers = route.request().headers();
    delete headers[orcaBrowserContextHeader];
    delete headers[orcaPageEnrollmentHeader];
    delete headers[orcaPageProofHeader];
    return route.continue({ headers });
  });
}

test('an open Orca page enrolls again after an isolated service restart', async ({ page, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId });
  attachPage(pd, page);
  await page.goto(canvasUrl(design));
  const marker = () => new URL(page.url()).searchParams.get(orcaTabMarkerParam);
  await expect.poll(marker).toBeTruthy();
  const originalMarker = marker();
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  const rejected = page.waitForResponse(async response => response.url().endsWith('/agent-targets') &&
    await response.headerValue(orcaPageProofHeader) === orcaPageProofRejected);
  const reenrolled = page.waitForResponse(async response => response.url().endsWith('/agent-targets') &&
    orcaPageProofSchema.safeParse(await response.headerValue(orcaPageProofHeader)).success);
  await design.restart('preserve-origins');
  await rejected;
  await reenrolled;
  await expect.poll(marker).not.toBe(originalMarker);
  expect(marker()).toBeTruthy();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
  await page.getByTestId('ide-status-indicator').click();
  await expect(page.getByTestId('ide-picker-popover').locator('.current-agent-choice')).toBeChecked();
});

test('filters live bot panes from both canvas pickers and sends to the selected chat', async ({ page, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId });
  attachPage(pd, page);
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.goto(canvasUrl(design));
  await page.getByTestId('ide-status-indicator').click();
  const picker = page.getByTestId('ide-picker-popover');
  const agents = picker.getByRole('radiogroup', { name: 'Agents', exact: true });
  const selected = agents.getByRole('radio', { name: designer + ' · Design review' });
  await expect(agents.getByRole('radio').first()).toHaveAccessibleName('Current · ' + pd);
  await expect(agents.getByRole('radio', { name: 'Current · ' + pd, checked: true })).toBeVisible();
  await expect(agents.getByRole('radio', { name: frontend + ' · Token handoff' })).toBeVisible();
  await expect(agents.getByRole('radio')).toHaveCount(7);
  const headerSearch = picker.getByRole('searchbox', { name: 'Find a thread' });
  await headerSearch.focus();
  await expect(headerSearch).toHaveCSS('box-shadow', /^rgb\(.+\) 0px 0px 0px 1px inset$/);
  await expect(headerSearch).toHaveCSS('border-top-width', '0px');
  await headerSearch.fill('designer review');
  await expect(agents.getByRole('radio')).toHaveCount(2);
  await selected.click();
  await expect(selected).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('ide-status-indicator').click();

  const composer = await openComment(page);
  await composer.locator('.agent-delivery-picker > button').click();
  const deliveryPicker = page.getByTestId('agent-target-picker');
  const deliverySearch = deliveryPicker.getByRole('searchbox', { name: 'Find a thread' });
  await deliverySearch.fill('frontend token');
  await expect(deliveryPicker.getByRole('radio')).toHaveCount(2);
  await expect(deliveryPicker.getByRole('radio', { name: new RegExp(frontend + ' · Token handoff') })).toBeVisible();
  await deliverySearch.fill('designer review');
  await deliveryPicker.getByRole('radio', { name: designer + ' · Design review' }).click();
  await expect(deliveryPicker).toBeHidden();
  await saveComment(page, composer, 'Send to the selected Designer chat', 'send');
  await expect.poll(() => orca.sent.map(args => args.slice(4, 8))).toEqual([
    ['--to', 'bot:' + designer, '--chat', 'designer-review'],
  ]);
});

function focusContrast(search: Locator) {
  return search.evaluate(node => {
    const { boxShadow, backgroundColor } = getComputedStyle(node);
    function luminance(color: string) {
      const rgb = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      if (!rgb) throw new Error('Expected an opaque computed color, got ' + color);
      const [red = 0, green = 0, blue = 0] = rgb.slice(1).map(channel => {
        const value = Number(channel) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    }
    const ring = luminance(boxShadow.split(')')[0] + ')');
    const fill = luminance(backgroundColor);
    return (Math.max(ring, fill) + 0.05) / (Math.min(ring, fill) + 0.05);
  });
}

test('two equal editor URLs keep their own Current and pin, and dispatch to the live chat', async ({ page, context, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, designerScoped: true,
    designerActive: true, designerHomeOnly: true, pdActive: false, frontendFault: '' });
  orca.sent.length = 0;
  orca.commands.length = 0;
  await context.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  const second = await context.newPage();
  const indicator = 'ide-status-indicator';
  const url = canvasUrl(design);
  const pickerIn = (tab: typeof page) => tab.getByTestId('ide-picker-popover');
  const currentIn = (tab: typeof page, bot: string) => pickerIn(tab).getByRole('radio', { name: 'Current · ' + bot, exact: true });
  attachPage(pd, page);
  attachPage(designer, second);
  try {
    await page.goto(url);
    await expect.poll(() => new URL(page.url()).searchParams.get(orcaTabMarkerParam)).toBeTruthy();
    const copied = await page.evaluate(() => ({ url: location.href, session: Object.entries(sessionStorage), name: window.name }));
    await second.addInitScript(({ session, name }) => {
      if (window !== window.top) return;
      for (const [key, value] of session) sessionStorage.setItem(key, value);
      window.name = name;
    }, copied);
    await second.goto(copied.url);
    for (const tab of [page, second]) await tab.getByTestId(indicator).click();
    await expect(currentIn(page, pd)).toHaveAttribute('aria-checked', 'true');
    await expect(currentIn(second, designer)).toHaveAttribute('aria-checked', 'true');
    const marker = new URL(page.url()).searchParams.get(orcaTabMarkerParam);
    expect(marker).toBeTruthy();
    expect(new URL(second.url()).searchParams.get(orcaTabMarkerParam)).not.toBe(marker);
    expect(stripOrcaTabMarker(new URL(page.url())).href).toBe(stripOrcaTabMarker(new URL(second.url())).href);

    const pin = pickerIn(page).getByRole('radio', { name: 'Orca · ' + designer + ' · Home', exact: true });
    await pin.click();
    await expect(pin).toHaveAttribute('aria-checked', 'true');
    await expect(currentIn(second, designer)).toHaveAttribute('aria-checked', 'true');
    await page.reload();
    await page.getByTestId(indicator).click();
    await expect(pin).toHaveAttribute('aria-checked', 'true');
    expect(new URL(page.url()).searchParams.get(orcaTabMarkerParam)).not.toBe(marker);
    await currentIn(page, pd).click();
    await expect(currentIn(page, pd)).toHaveAttribute('aria-checked', 'true');
    await expect(currentIn(second, designer)).toHaveAttribute('aria-checked', 'true');

    await page.getByTestId(indicator).click();
    const form = await openComment(page);
    await page.route('**/dispatch-agent', async route => {
      expect(await route.request().headerValue(orcaCurrentDeliveryHeader)).toBe('1');
      expect(orcaPageProofSchema.safeParse(await route.request().headerValue(orcaPageProofHeader)).success).toBe(true);
      orca.state.pdActiveChat = 'pd-review';
      await route.continue();
    });
    await saveComment(page, form, 'Follow the active chat when this comment is sent', 'send');
    await expect.poll(() => orca.sent.map(args => args.slice(4, 8))).toEqual([
      ['--to', 'bot:' + pd, '--chat', 'pd-review'],
    ]);
    await page.getByTestId(indicator).click();
    await expect(pickerIn(page).getByRole('radio', { name: 'Orca · ' + pd + ' · Review', exact: true })).toBeVisible();
    const review = currentIn(page, pd + ' · Review');
    await expect(review).toHaveAttribute('aria-checked', 'true');
    await expect(review).toHaveText('Current · ' + pd + ' · Review');
    await expect(currentIn(second, designer)).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId(indicator).click();
    await expect(page.getByTestId(indicator)).toHaveAttribute('data-tooltip', 'Current · ' + pd + ' · Review');
    const readCommands = orca.commands.filter(args => args[0] !== 'orchestration');
    expect(readCommands).toContainEqual(['tab', 'list', '--worktree', 'all', '--json']);
    expect([...new Set(readCommands.map(args => args.slice(0, 2).join(' ')))].sort())
      .toEqual(['bot chats', 'tab list', 'terminal list', 'worktree ps']);
  } finally {
    orca.documents.clear();
    Object.assign(orca.state, { designerScoped: false, designerActive: false, pdActive: false, pdActiveChat: '' });
    await second.close();
  }
});

test('a rejected automatic comment refreshes the current agent with the picker closed', async ({ page, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, designerScoped: true,
    designerActive: true, designerHomeOnly: true, pdActive: false, frontendFault: '' });
  orca.sent.length = 0;
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  try {
    await useLegacyFocus(page);
    await page.goto(canvasUrl(design));
    const form = await openComment(page);
    await expect(form.locator('.agent-delivery-picker > button')).toHaveAttribute('aria-description', 'Orca · ' + designer + ' · Home');
    orca.hooks.beforePdRoster = async () => { enter(); await paused; };
    const threadId = await saveComment(page, form, 'Save this comment while the current workspace changes', 'send');
    await entered;
    const targetRefresh = page.waitForResponse(async response => {
      if (!response.ok() || !response.url().endsWith('/agent-targets') || response.request().headers()['cache-control'] !== 'no-cache') return false;
      return scopedAgentTargetsSchema.parse((await response.json()).data).currentOrcaLabel === pd;
    });
    let sawRejectedReceipt = false;
    await page.route('**/api/working-copies/*/comments/' + threadId + '/dispatches', async route => {
      const response = await route.fetch();
      if (response.ok()) {
        const { data } = await response.json();
        sawRejectedReceipt ||= agentDeliveryStatusesSchema.parse(data).some(({ dispatch }) =>
          dispatch.delivery.phase === 'settled' && dispatch.delivery.code === 'target_changed');
      }
      await route.fulfill({ response });
    });
    Object.assign(orca.state, { designerActive: false, pdActive: true });
    resume();
    const { data } = await (await targetRefresh).json();
    expect(scopedAgentTargetsSchema.parse(data)).toMatchObject({ currentOrcaLabel: pd, selectionState: 'default' });
    await expect.poll(() => sawRejectedReceipt).toBe(true);
    expect(orca.sent).toEqual([]);
    await page.getByTestId('ide-status-indicator').click();
    await expect(page.getByTestId('ide-picker-popover').locator('.current-agent-choice')).toHaveAttribute('aria-checked', 'true');
  } finally {
    resume();
    delete orca.hooks.beforePdRoster;
    Object.assign(orca.state, { designerScoped: false, designerActive: false, pdActive: false });
  }
});

test.describe('Current delivery while Orca is slow', () => {
  test.use({
    orcaCommand: async ({}, use) => use(async (args, signal, purpose) => {
      if (args[0] === 'terminal' && args[1] === 'list' && args.includes('--worktree')) {
        await delay(10_000, undefined, { signal });
      }
      return orca.run(args, signal, purpose);
    }),
  });

  test('a final topology timeout preserves the comment and shows a retryable connection failure', async ({ page, design }) => {
    Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId });
    orca.sent.length = 0;
    attachPage(pd, page);
    await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
    await page.goto(canvasUrl(design));
    await saveComment(page, await openComment(page), 'A saved comment with an Orca connection timeout', 'send');

    const message = page.locator('.canvas-thread-popup .thread-primary-message');
    await expect(message.getByRole('alert')).toHaveText('Delivery failed', { timeout: orcaCurrentTopologyTimeoutMs + 3_000 });
    await expect(message.getByText('Could not verify the agent connection.')).toBeVisible();
    await expect(message.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
    await expect(message.getByText('A saved comment with an Orca connection timeout')).toBeVisible();
    expect(orca.sent).toEqual([]);
  });
});

test.describe('reconciling a slow Orca pool', () => {
  let slow = false;
  test.use({ orcaCommand: async ({}, use) => use(async (args, signal, purpose) => {
    if (slow) await delay(2500, undefined, { signal });
    return orca.run(args, signal, purpose);
  }) });

  test('recovers the accepted receipt after the 30-second POST deadline without resending', async ({ page, design }) => {
    slow = false;
    Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId });
    orca.sent.length = 0;
    attachPage(pd, page);
    try {
      await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
      await page.goto(canvasUrl(design));
      const form = await openComment(page);
      await form.getByRole('textbox').fill('Deliver this comment pool once after reconciling the slow receipt');
      await addCommentToPool(page, form);
      const send = page.locator('.comment-pool-segment > button');
      await expect(send).toBeEnabled();
      const path = canvasTaskPath(design.workingCopyId);
      await page.route('**' + path, async route => {
        if (route.request().method() === 'POST') slow = true;
        await route.continue();
      });
      const aborted = page.waitForEvent('requestfailed', { predicate: request => new URL(request.url()).pathname === path, timeout: 50_000 });
      const receipt = page.waitForResponse(async response => new URL(response.url()).pathname.startsWith(path + '/') &&
        response.ok() && (await response.json()).data?.dispatch?.delivery?.status === 'accepted', { timeout: 60_000 });
      await send.click();
      await aborted;
      await receipt;
      await expect(page.locator('.global-notice')).toHaveText('Sent 1 comment');
      expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', 'pd-home']]);
    } finally { slow = false; }
  });
});

for (const theme of ['light', 'dark'] as const) {
  test(`retains search focus and a contrasting 1px ring in both ${theme} pickers`, async ({ page, design }) => {
    Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, frontendFault: '' });
    attachPage(pd, page);
    await page.addInitScript(uiTheme => {
      if (window.top !== window) return;
      localStorage.setItem('helpra.ui.language', 'en');
      localStorage.setItem('helpra-design-ui-theme', uiTheme);
    }, theme);
    await page.goto(canvasUrl(design));
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const checkRefresh = async (picker: Locator, agents: Locator) => {
      const search = picker.getByRole('searchbox', { name: 'Find a thread' });
      await expect(agents.getByRole('radio')).toHaveCount(7);
      await search.focus();
      await expect(search).toHaveCSS('box-shadow', /^rgb\(.+\) 0px 0px 0px 1px inset$/);
      await expect(search).toHaveCSS('border-top-width', '0px');
      expect(await focusContrast(search)).toBeGreaterThanOrEqual(3);
      await search.fill('home');
      await expect(agents.getByRole('radio')).toHaveCount(4);
      orca.state.frontendFault = 'error';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(agents.getByRole('radio')).toHaveCount(3);
      await expect(search).toBeFocused();
      await expect(search).toHaveValue('home');
      await search.fill('');
      await expect(agents.getByRole('radio')).toHaveCount(4);
      await expect(search).toBeFocused();
      orca.state.frontendFault = '';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(agents.getByRole('radio')).toHaveCount(7);
    };

    await page.getByTestId('ide-status-indicator').click();
    const connection = page.getByTestId('ide-picker-popover');
    await checkRefresh(connection, connection.getByRole('radiogroup', { name: 'Agents', exact: true }));
    await page.getByTestId('ide-status-indicator').click();
    await expect(connection).toBeHidden();
    const composer = await openComment(page);
    await composer.locator('.agent-delivery-picker > button').click();
    const delivery = page.getByTestId('agent-target-picker');
    await checkRefresh(delivery, delivery);
  });
}

for (const variant of [
  { theme: 'dark', language: 'ru', prefix: 'Текущий', group: 'Агенты' },
  { theme: 'light', language: 'en', prefix: 'Current', group: 'Agents' },
]) {
  test(`legacy clients follow Orca browser focus and restore Current in ${variant.theme} / ${variant.language}`, async ({ page, design }) => {
    Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, designerScoped: true,
      designerActive: true, designerHomeOnly: true, pdActive: false, frontendFault: '' });
    try {
      await useLegacyFocus(page);
      await page.addInitScript(({ theme, language }) => {
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, variant);
      await page.goto(canvasUrl(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', variant.theme);
      const indicator = page.getByTestId('ide-status-indicator');
      await indicator.click();
      const popup = page.getByTestId('ide-picker-popover');
      const group = popup.getByRole('radiogroup', { name: variant.group, exact: true });
      const current = group.getByRole('radio').first();
      await expect(current).toHaveAccessibleName(variant.prefix + ' · ' + designer);
      await expect(current).toHaveAttribute('aria-checked', 'true');
      await expect(current).toHaveCSS('border-top-width', '0px');
      await expect(popup).toHaveCSS('border-top-width', '0px');

      Object.assign(orca.state, { designerActive: false, pdActive: true });
      await expect(current).toHaveAccessibleName(variant.prefix + ' · ' + pd);
      const manual = group.getByRole('radio', { name: 'Orca · ' + designer + ' · Home', exact: true });
      await manual.click();
      await expect(manual).toHaveAttribute('aria-checked', 'true');
      Object.assign(orca.state, { designerActive: true, pdActive: false });
      await expect(current).toHaveAccessibleName(variant.prefix + ' · ' + designer);
      await expect(current).toHaveAttribute('aria-checked', 'false');
      await expect(manual).toHaveAttribute('aria-checked', 'true');
      await current.click();
      await expect(current).toHaveAttribute('aria-checked', 'true');
      await expect(manual).toHaveAttribute('aria-checked', 'false');
      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
      await indicator.click();
      Object.assign(orca.state, { designerActive: false, pdActive: true });
      await expect(current).toHaveAccessibleName(variant.prefix + ' · ' + pd);
      await expect(current).toHaveAttribute('aria-checked', 'true');
    } finally {
      Object.assign(orca.state, { designerScoped: false, designerActive: false, pdActive: false });
    }
  });
}

test('two verified Designer pages keep Current alongside PD through a copy change and Home', async ({ page, context, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, designerScoped: true, designerHomeOnly: true });
  const designerA = await context.newPage();
  const designerB = await context.newPage();
  attachPage(pd, page);
  attachPage(designer, designerA);
  const documentId = 'second-designer';
  attachPage(documentId, designerB);
  const original = canvasUrl(design);
  const other = await design.client.operation('design_create_project', {
    operationId: crypto.randomUUID(), name: 'Separate design copy', template: 'empty',
  }, contextSchema);
  const extra = { bot: designer, documentId, search: new URL(original).search };
  orca.extraEditors.push(extra);
  const openPicker = async (tab: Page, bot: string) => {
    await tab.getByTestId('ide-status-indicator').click();
    await expect(tab.getByTestId('ide-picker-popover').locator('.current-agent-choice')).toHaveAttribute('aria-checked', 'true');
    await expect(tab.getByTestId('ide-picker-popover').locator('.current-agent-choice')).toHaveAccessibleName(new RegExp(' · ' + bot + '$'));
  };
  try {
    await Promise.all([page.goto(original), designerA.goto(original), designerB.goto(original)]);
    await Promise.all([openPicker(page, pd), openPicker(designerA, designer), openPicker(designerB, designer)]);
    await designerA.getByTestId('ide-status-indicator').click();
    extra.search = '?' + new URLSearchParams({ workingCopyId: other.workingCopyId });
    await designerB.goto(design.controlOrigin + '/' + extra.search);
    await Promise.all([openPicker(designerA, designer), openPicker(designerB, designer)]);
    await designerA.getByTestId('ide-status-indicator').click();
    extra.search = '';
    await designerB.goto(design.controlOrigin + '/');
    await openPicker(designerA, designer);
    await expect(page.getByTestId('ide-picker-popover').locator('.current-agent-choice')).toHaveAccessibleName(new RegExp(' · ' + pd + '$'));
  } finally {
    orca.extraEditors.length = 0;
    await Promise.all([designerA.close(), designerB.close()]);
  }
});
