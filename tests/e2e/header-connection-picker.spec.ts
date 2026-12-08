import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { fakeOrca } from '../fixtures/orca.js';
import { alpha, beta } from '../fixtures/t3code.js';
import { addCommentToPool, canvasUrl, openComment, requireT3, saveComment, selectCommentDelivery } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { expect, test } from './fixture.js';
import type { Locator, Page } from '@playwright/test';

const desktop = fakeOrca();
const chats = [
  { id: 'home', bot: 'Sample Designer', name: 'Home', state: 'idle' },
  { id: 'review', bot: 'Sample Designer', name: 'Комментарий к базе знаний', state: 'idle' },
  { id: 'busy', bot: 'Sample Frontend', name: 'Home', state: 'working' },
  { id: 'release', bot: 'Sample Project', name: 'Главный чат по релизу продукта', state: 'idle' },
];
const closed = new Set<string>();
const delivered: { to: string; body: string }[] = [];

test.use({
  t3Enabled: true,
  userAgent: 'Mozilla/5.0 Chrome/140 Electron/36.0',
  orcaCommand: async ({}, use) => use(async args => {
    const live = chats.filter(chat => !closed.has(chat.id));
    if (args[0] === 'worktree') return { worktrees: [{ worktreeId: 'worktree-fixture', isActive: true, displayName: 'Sample Project',
      agents: live.map(chat => ({ address: 'orca_session_id:' + chat.id, paneKey: chat.id + ':leaf',
        displayName: chat.bot, conversationName: chat.name })),
    }] };
    if (args[0] === 'terminal') return { terminals: [] };
    if (args[0] === 'agent') return { places: live.filter(chat => args[2] === 'orca_session_id:' + chat.id).map(chat =>
      ({ worktreeId: 'worktree-fixture', kind: 'chat', paneKey: chat.id + ':leaf', state: chat.state })) };
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const to = args[args.indexOf('--to') + 1];
      const file = args[args.indexOf('--body-file') + 1];
      if (!file || !to || !live.some(chat => to === 'orca_session_id:' + chat.id)) throw new Error('Unexpected recipient');
      delivered.push({ to, body: await readFile(file, 'utf8') });
      return { messageId: 'fixture-delivery' };
    }
    return desktop.run(args);
  }),
});

test.beforeEach(({ design }) => {
  Object.assign(desktop.state, { origin: design.controlOrigin, workingCopyId: design.workingCopyId });
  closed.clear();
  delivered.length = 0;
});

async function openPicker(page: Page) {
  await page.getByTestId('ide-status-indicator').click();
  const popup = page.getByTestId('ide-picker-popover');
  await expect(popup).toBeVisible();
  return popup;
}

const home = 'Orca · Sample Designer · Home';
const review = 'Orca · Sample Designer · Комментарий к базе знаний';
const busy = 'Orca · Sample Frontend · Home';

async function choose(group: Locator, name: string) {
  const option = group.getByRole('radio', { name, exact: true });
  await option.click();
  await expect(option).toHaveAttribute('aria-checked', 'true');
  await expect(option.locator('.connection-picker-check svg')).toHaveCount(1);
}

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test('selects and sends to the exact Orca chat in ' + theme + ' ' + language, async ({ page, design }, info) => {
      const agentLabel = language === 'ru' ? 'Агенты' : 'Agents';
      await installHost(page, theme, language, async () => ({ delivered: true }), 'desktop', { id: 'fixture-desktop', name: 'Desktop' });
      await page.addInitScript(({ theme, language }) => {
        if (window !== window.top) return;
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      await page.goto(canvasUrl(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      await expect(page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
      const popup = await openPicker(page);
      await expect(popup.getByRole('radiogroup')).toHaveCount(1);
      const agents = popup.getByRole('radiogroup', { name: agentLabel, exact: true });
      const current = agents.getByRole('radio').first();
      await expect(current).toHaveAccessibleName(language === 'ru' ? 'Текущий · Desktop' : 'Current · Desktop');
      await expect(current).toHaveAttribute('aria-checked', 'true');
      await expect(agents.getByRole('radio').and(agents.locator('button:not(.current-agent-choice)'))).toHaveCount(7);
      await expect(agents.getByRole('radio', { name: 'Orca', exact: true })).toHaveCount(0);
      await expect(agents.getByRole('radio', { name: 'T3 Code', exact: true })).toHaveCount(0);
      expect(await popup.evaluate(element => {
        const probe = document.createElement('span');
        probe.style.boxShadow = 'var(--shadow-lift)';
        element.append(probe);
        const actual = getComputedStyle(element).boxShadow;
        const matches = actual !== 'none' && actual === getComputedStyle(probe).boxShadow;
        probe.remove();
        return matches;
      })).toBe(true);
      await expect(agents.getByRole('radio', { name: busy }).locator('.connection-picker-dot')).toHaveAttribute('data-state', 'busy');
      await choose(agents, home);
      await expect(current).toHaveAttribute('aria-checked', 'false');
      expect(await agents.getByRole('radio', { name: home }).locator('svg').evaluate(icon => {
        const sample = document.createElement('span');
        sample.style.color = 'var(--text-copper)';
        icon.parentElement?.append(sample);
        const result = getComputedStyle(icon).color === getComputedStyle(sample).color;
        sample.remove();
        return result;
      })).toBe(true);
      await expect(popup.locator('select, [title]')).toHaveCount(0);
      expect(await popup.evaluate(surface => [surface, ...surface.querySelectorAll('button, section, span')].every(item => {
        const style = getComputedStyle(item);
        return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
          .every(width => width === '0px') && !style.boxShadow.includes('inset');
      }))).toBe(true);
      await expect(agents).toHaveCSS('scrollbar-gutter', 'stable');
      const longName = agents.getByRole('radio', { name: /Главный чат по релизу/ }).locator('.connection-picker-name');
      await expect(longName).toHaveCSS('text-overflow', 'ellipsis');
      expect(await longName.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
      await page.mouse.move(720, 600);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      const scratch = process.env.HELPRA_CONNECTION_SCREENSHOTS;
      const shot = scratch ? join(scratch, `popover-${theme}-${language}.png`) : info.outputPath('popover.png');
      await page.screenshot({ path: shot, animations: 'disabled' });

      await choose(agents, 'Desktop');
      await expect(page.getByTestId('ide-status-indicator')).toHaveAccessibleName(/Desktop/);
      const t3 = agents.getByRole('radio', { name: /^T3 Code · Design review.*re-alpha/ });
      const selected = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/agent-targets/select'));
      await t3.click();
      expect((await selected).postDataJSON().destination).toMatchObject({ providerId: 't3code', targetRef: 't3code:thread:' + alpha });
      await expect(t3).toHaveAttribute('aria-checked', 'true');
      await expect(agents.getByRole('radio', { name: home })).toBeVisible();
      await choose(agents, review);
      await page.reload();
      await openPicker(page);
      await expect(agents.getByRole('radio', { name: review, checked: true })).toBeVisible();
      await page.keyboard.press('Escape');

      const threadId = await saveComment(page, await openComment(page), 'A note for the selected chat', 'send');
      await expect.poll(() => delivered).toEqual([{ to: 'orca_session_id:review', body: expect.stringContaining('A note for the selected chat') }]);
      if (theme !== 'dark' || language !== 'en') return;

      await page.goto(canvasUrl(design) + '&threadId=' + threadId);
      await openPicker(page);
      await choose(agents, busy);
      await page.keyboard.press('Escape');
      const thread = page.locator('.canvas-thread-popup');
      const replyBox = thread.getByRole('textbox');
      const footer = thread.locator('footer');
      await replyBox.fill('A reply for the busy chat');
      await selectCommentDelivery(page, footer, 'Send');
      await footer.getByRole('button', { name: 'Send', exact: true }).click();
      await expect.poll(() => delivered.at(-1)).toEqual({ to: 'orca_session_id:busy', body: expect.stringContaining('A reply for the busy chat') });

      await page.goto(canvasUrl(design));
      const comment = await openComment(page, 'Explore the product');
      await comment.getByRole('textbox').fill('A pooled note for the next selection');
      await addCommentToPool(page, comment);
      const sendPool = page.locator('.comment-pool-segment > button');
      await expect(sendPool).toHaveText('1');
      await openPicker(page);
      await choose(agents, home);
      await page.keyboard.press('Escape');
      await sendPool.click();
      await expect.poll(() => delivered.at(-1)).toEqual({ to: 'orca_session_id:home', body: expect.stringContaining('A pooled note for the next selection') });
    });
  }
}

test('refreshes closed and recovered chats while open and sends only to the chosen survivor', async ({ page, design }) => {
  await installHost(page, 'dark', 'ru', async () => ({ delivered: true }));
  await page.goto(canvasUrl(design));
  const popup = await openPicker(page);
  const agents = popup.getByRole('radiogroup', { name: /^(Агенты|Agents)$/ });
  await choose(agents, review);
  for (const id of ['review', 'busy', 'release']) closed.add(id);
  await expect(agents.getByRole('radio', { name: /^Orca · / })).toHaveText([home], { timeout: 18_000 });
  await expect(popup.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(popup.getByText(/^(Выберите доступного агента|Choose a live agent)/)).toHaveCount(0);
  closed.delete('busy');
  await expect(agents.getByRole('radio', { name: busy })).toBeVisible({ timeout: 18_000 });
  closed.add('busy');
  await expect(agents.getByRole('radio', { name: /^Orca · / })).toHaveText([home], { timeout: 18_000 });
  await page.keyboard.press('Escape');
  const form = await openComment(page);
  await form.getByRole('button', { name: /^(Способ отправки|Delivery options)$/ }).click();
  await expect(page.getByRole('menuitemradio', { name: /^(Отправить|Send)$/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  await openPicker(page);
  await choose(agents, home);
  await page.keyboard.press('Escape');
  await saveComment(page, form, 'Only the confirmed survivor should get this comment', 'send');
  await expect.poll(() => delivered).toEqual([
    { to: 'orca_session_id:home', body: expect.stringContaining('Only the confirmed survivor') },
  ]);
});

test('routes each same-name T3 chat by its stable ID and queues the busy one', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  const popup = await openPicker(page);
  const agents = popup.getByRole('radiogroup', { name: /^(Агенты|Agents)$/ });
  const ready = agents.getByRole('radio', { name: /Design review.*re-alpha/ });
  const tooltip = page.getByRole('tooltip');
  await expect(ready).toBeEnabled();
  await ready.focus();
  await ready.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await expect(ready).toBeFocused();
  await expect(ready).toHaveCSS('outline-width', '1px');
  await expect(tooltip).toContainText(/Design review.*thread-fixture-alpha/);
  await page.keyboard.press('Enter');
  await expect(ready).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await saveComment(page, await openComment(page), 'For the ready T3 chat', 'send');
  await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([alpha]);
  await openPicker(page);
  const row = agents.getByRole('radio', { name: /Design review.*ure-beta/ });
  await expect(row.locator('.connection-picker-dot')).toHaveAttribute('data-state', 'busy');
  await row.hover();
  await expect(tooltip).toContainText(/Design review.*thread-fixture-beta/);
  await row.click();
  await expect(row).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  const form = await openComment(page, 'Explore the product');
  const queue = /^(В очередь|Queue)$/;
  await form.getByRole('textbox').fill('For the busy T3 chat');
  await selectCommentDelivery(page, form, queue);
  await form.getByRole('button', { name: queue, exact: true }).click();
  await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([alpha, beta]);
  expect(delivered).toEqual([]);
});

test('identifies synced chats on distinct installations in the radio name and tooltip', async ({ page, design }) => {
  const label = 'Synced design review with a chat title long enough to require truncation';
  const thread = 'synced:review:thread';
  await page.route('**/api/working-copies/*/agent-targets', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const envelope = z.object({ ok: z.literal(true), data: scopedAgentTargetsSchema }).parse(await response.json());
    const source = envelope.data.targets.find(target => target.providerId === 't3code');
    if (!source) throw new Error('Missing T3 fixture chat');
    const targets = ['install-15fe740a', 'install-ca523f8c'].map(instanceId => ({
      ...source, instanceId, label, targetRef: 't3code:thread:' + thread, transport: 'personal-bridge',
      environment: { label: 'Shared workstation', locality: 'remote' },
    }));
    await route.fulfill({ response, json: { ...envelope,
      data: { ...envelope.data, targets: [...envelope.data.targets.filter(target => target.providerId !== 't3code'), ...targets] } } });
  });
  await page.goto(canvasUrl(design));
  const picker = await openPicker(page);
  const group = picker.getByRole('radiogroup', { name: /^(Агенты|Agents)$/ });
  const search = picker.getByRole('searchbox');
  for (const id of ['15fe740a', 'ca523f8c']) {
    const radio = group.getByRole('radio', { name: 'T3 Code · ' + label + ' · ' + id, exact: true });
    const name = radio.locator('.connection-picker-name');
    expect(await name.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    await expect(radio.locator('.connection-picker-installation')).toHaveText('· ' + id);
    await expect(async () => {
      await search.hover();
      await radio.hover();
      await expect(page.getByRole('tooltip')).toHaveText(
        new RegExp(label + ' · .*Shared workstation · .*' + thread + ' · ' + id), { timeout: 1500 },
      );
    }).toPass({ timeout: 10_000 });
  }
  await expect(picker.locator('[title], select')).toHaveCount(0);
});
