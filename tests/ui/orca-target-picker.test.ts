import { chromium, expect as ui, type Browser, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { botChats, multiOrcaFixture, secondBot, twoOrcaBots } from '../fixtures/multi-orca.js';
import { agentFixture, board, electron } from '../service/agent-harness.js';
import { pickCommentTarget } from './comment-target.js';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { orcaLegacyEnrollment, orcaPageEnrollmentHeader } from '../../src/contracts/orca-browser-context.js';
import { agentTargetIdentity, keyOfTarget } from '../../src/shared/agent-dispatch.js';

const targetsRoute = '**/api/working-copies/*/agent-targets';
const legacyEnrollment = (page: Page) => page.waitForResponse(async response => response.url().endsWith('/agent-targets') &&
  await response.headerValue(orcaPageEnrollmentHeader) === orcaLegacyEnrollment);

let directory: string;
let browser: Browser;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'design-orca-picker-'));
  await build({ configFile: 'vite.ui.config.ts', logLevel: 'silent', build: { outDir: directory } });
  browser = await chromium.launch();
});

afterAll(async () => {
  try { await browser?.close(); }
  finally { if (directory) await rm(directory, { recursive: true, force: true }); }
});

const picker = (page: Page) => page.getByTestId('agent-target-picker');
const explicitAgent = (page: Page, title: RegExp) => picker(page).getByRole('radio', { name: title })
  .and(picker(page).locator('[role=radio]:not(.current-agent-choice)'));
const trigger = (surface: Locator) => surface.locator('.agent-delivery-picker > button');
const options = /^(Способ отправки|Delivery options)$/;
const send = /^(Отправить|Send)$/;
const mailbox = /^(В очередь|Queue)$/;
const queue = /^(В пул|Add to pool)$/;

async function expectFooterRow(surface: Locator) {
  const footer = surface.locator('.comment-composer-footer');
  await ui(footer).toHaveCSS('flex-wrap', 'nowrap');
  await ui(footer.locator('[title]')).toHaveCount(0);
  const dot = trigger(footer);
  await ui(dot.locator('.service-dot.detected')).toBeVisible();
  const [indicator, submit] = await Promise.all([dot.boundingBox(), footer.locator('button[type=submit]').boundingBox()]);
  if (!indicator || !submit) throw new Error('Missing comment footer controls');
  expect(indicator.x + indicator.width).toBeLessThan(submit.x);
  expect(indicator.y + indicator.height / 2).toBeCloseTo(submit.y + submit.height / 2);
}

async function openDraft(page: Page, text = 'Start your workspace') {
  const boardButton = page.frameLocator('article.artboard.active iframe').getByRole('button', { name: text, exact: true });
  await ui(boardButton).toBeVisible();
  const tool = page.getByRole('button', { name: /^(Оставить комментарий|Leave comment)$/ });
  if (await tool.getAttribute('aria-pressed') !== 'true') await tool.click();
  await pickCommentTarget(page, boardButton);
  const draft = page.locator('.canvas-comment-composer');
  await ui(draft).toBeVisible();
  return draft;
}

async function setMode(page: Page, surface: Locator, label: RegExp) {
  const direct = surface.getByRole('button', { name: label });
  if (!await direct.count()) {
    await surface.getByRole('button', { name: options }).click();
    await page.getByRole('menuitemradio', { name: label }).click();
  }
  return direct;
}

async function choose(page: Page, surface: Locator, title: RegExp) {
  await ui(trigger(surface)).toBeVisible();
  await trigger(surface).click();
  await ui(picker(page).getByRole('radio')).toHaveCount(4);
  const option = explicitAgent(page, title);
  await ui(option).toHaveCount(1);
  await option.click();
  await ui(picker(page)).toBeHidden();
}

test('switches Orca chats, starts a fresh browser session on Current and sends each action to its chosen chat', async () => {
  const orca = multiOrcaFixture('bot');
  const fx = await agentFixture({ orcaCommand: orca.run, uiDir: directory }, { DESIGN_T3_ENABLED: '0' });
  orca.state.origin = fx.control();
  orca.state.workingCopyId = fx.workingCopyId;
  const url = fx.control() + '/?' + new URLSearchParams({ workingCopyId: fx.workingCopyId, artboardId: board });
  const first = await browser.newContext({ userAgent: electron });
  let fresh: Awaited<ReturnType<Browser['newContext']>> | undefined;
  try {
    const page = await first.newPage();
    orca.hooks.editorTitle = () => page.title();
    orca.state.duplicate = true;
    const servedTargets = legacyEnrollment(page);
    await page.goto(url);
    const { targets } = scopedAgentTargetsSchema.parse((await (await servedTargets).json()).data);
    const keys = targets.map(agentTargetIdentity);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(keys.length);
    const draft = await openDraft(page);
    await ui(trigger(draft)).toHaveAttribute('data-tooltip', /Navigation review/);
    await expectFooterRow(draft);
    await choose(page, draft, /Checkout review/);
    await ui(trigger(draft)).toHaveAttribute('data-tooltip', /Checkout review/);
    await choose(page, draft, /Navigation review/);
    await ui(trigger(draft)).toHaveAttribute('data-tooltip', /Navigation review/);
    await choose(page, draft, /Checkout review/);

    fresh = await browser.newContext({ userAgent: electron, storageState: await first.storageState() });
    const restored = await fresh.newPage();
    orca.hooks.editorTitle = () => restored.title();
    await restored.route(targetsRoute, async route => {
      const response = await route.fetch();
      const body = await response.json();
      const data = scopedAgentTargetsSchema.parse(body.data);
      const first = data.targets[0];
      if (!first) { await route.fulfill({ response }); return; }
      const webhook = { ...first, providerId: 'webhook', instanceId: 'webhook', targetRef: 'webhook-fixture', transport: 'webhook', label: 'Webhook' };
      await route.fulfill({ response, json: { ...body, data: { ...data, targets: [...data.targets, webhook] } } });
    });
    await restored.goto(url);
    const composer = await openDraft(restored);
    await ui(trigger(composer)).toHaveAttribute('data-tooltip', /Navigation review/);
    await trigger(composer).click();
    await ui(picker(restored).getByRole('radio', { name: /Checkout review/ })).toHaveAttribute('aria-checked', 'false');
    await ui(picker(restored).getByRole('radio', { name: 'Webhook' })).toBeVisible();
    await restored.keyboard.press('Escape');
    await trigger(composer).click();
    await picker(restored).getByRole('radio', { name: /Checkout review/ }).click();
    await ui(picker(restored)).toBeHidden();

    await composer.getByRole('textbox').fill('First delivery from the draft');
    await (await setMode(restored, composer, send)).click();
    await ui.poll(() => orca.sent.length).toBe(1);

    const thread = restored.locator('.canvas-thread-popup');
    const reply = thread.getByRole('textbox');
    await expectFooterRow(thread);
    await reply.fill('A reply from the same discussion');
    await (await setMode(restored, thread.locator('footer'), send)).click();
    await ui.poll(() => orca.sent.length).toBe(2);

    const pooled = await openDraft(restored, 'Explore the product');
    await pooled.getByRole('textbox').fill('A comment queued for the other chat');
    await (await setMode(restored, pooled, queue)).click();
    const capsule = restored.locator('.header-comment-control');
    await trigger(capsule).click();
    await ui(picker(restored).getByRole('button', { name: 'Webhook' })).toHaveCount(0);
    await explicitAgent(restored, /Navigation review/).click();
    await ui(picker(restored)).toBeHidden();
    const plane = capsule.getByRole('button', { name: /^(Отправить пул агенту|Send pool to agent).*\(1\)$/ });
    await ui(plane).toHaveAttribute('aria-disabled', 'false');
    await plane.click();
    await ui.poll(() => orca.sent.length).toBe(3);
    await ui(plane).toHaveCount(0);

    expect(orca.sent.map(({ args }) => args[args.indexOf('--chat') + 1])).toEqual([botChats[1]?.id, botChats[1]?.id, botChats[0]?.id]);
    expect(orca.sent.map(({ body }) => body)).toEqual(['First delivery from the draft', 'A reply from the same discussion',
      'A comment queued for the other chat'].map(body => expect.stringContaining(body)));
  } finally {
    try { await fresh?.close(); await first.close(); }
    finally { await fx.close(); }
  }
});

test('enables Send and gates Queue in empty and filled Orca composers, including a working child chat', async () => {
  const orca = multiOrcaFixture('bot');
  const fx = await agentFixture({ orcaCommand: orca.run, uiDir: directory }, { DESIGN_T3_ENABLED: '0' });
  orca.state.origin = fx.control();
  orca.state.workingCopyId = fx.workingCopyId;
  const url = fx.control() + '/?' + new URLSearchParams({ workingCopyId: fx.workingCopyId, artboardId: board });
  const context = await browser.newContext({ userAgent: electron });
  try {
    const page = await context.newPage();
    orca.hooks.editorTitle = () => page.title();
    await page.addInitScript(() => { localStorage.setItem('helpra-design-ui-theme', 'dark'); });
    await page.goto(url);
    const draft = await openDraft(page);
    await ui(page.getByTestId('ide-status-indicator')).toHaveAttribute('data-ide-status', 'detected');

    async function openModes(surface: Locator) {
      await surface.getByRole('button', { name: options }).click();
      for (const name of [send, queue, /^(Сохранить|Save)$/]) {
        await ui(page.getByRole('menuitemradio', { name })).toBeEnabled();
      }
      await ui(page.getByRole('menuitemradio', { name: mailbox })).toBeDisabled();
    }

    await ui(draft.getByRole('textbox')).toHaveValue('');
    await ui(draft.locator('button[type=submit]')).toBeDisabled();
    await openModes(draft);
    await page.keyboard.press('Escape');
    await ui(trigger(draft)).toHaveAttribute('data-tooltip', /Navigation review/);
    await draft.getByRole('textbox').fill('Send a comment to the open Home chat');
    await openModes(draft);
    await page.getByRole('menuitemradio', { name: send }).click();
    await draft.getByRole('button', { name: send }).click();
    await ui.poll(() => orca.sent.length).toBe(1);

    const reply = page.locator('.canvas-thread-popup');
    const footer = reply.locator('footer');
    await ui(reply.getByRole('textbox')).toHaveValue('');
    await ui(footer.locator('button[type=submit]')).toBeDisabled();
    await openModes(footer);
    await page.keyboard.press('Escape');
    await choose(page, footer, /Checkout review/);
    await reply.getByRole('textbox').fill('Send a reply to the working child chat');
    await openModes(footer);
    await page.getByRole('menuitemradio', { name: send }).click();
    const receipt = page.waitForResponse('**/dispatch-agent');
    await footer.getByRole('button', { name: send }).click();
    const admitted = await receipt;
    const threadId = new URL(admitted.url()).pathname.split('/').at(-2);
    if (!threadId) throw new Error('Missing discussion in the dispatch route');
    const { data: { dispatch } } = await admitted.json();
    await ui.poll(async () => {
      const messages = await fx.statuses(threadId);
      return messages.find(item => item.messageId === dispatch.messageId)?.dispatch.delivery;
    }).toMatchObject({ phase: 'settled', status: 'accepted', externalMessageId: 'fixture-mail-2' });
    expect(orca.sent.map(({ args }) => args[args.indexOf('--chat') + 1])).toEqual([botChats[0]?.id, botChats[1]?.id]);
    expect(orca.sent[1]?.body).toContain('Send a reply to the working child chat');
  } finally {
    try { await context.close(); }
    finally { await fx.close(); }
  }
});

test('keeps the reply footer selector when only one Orca chat survives', async () => {
  const orca = multiOrcaFixture('bot');
  const fx = await agentFixture({ orcaCommand: orca.run, uiDir: directory }, { DESIGN_T3_ENABLED: '0' });
  Object.assign(orca.state, { origin: fx.control(), workingCopyId: fx.workingCopyId });
  const context = await browser.newContext({ userAgent: electron });
  try {
    const saved = await fx.comment('A saved discussion');
    const url = fx.control() + '/?' + new URLSearchParams({
      workingCopyId: fx.workingCopyId, artboardId: board, threadId: saved.thread.id,
    });
    const page = await context.newPage();
    orca.hooks.editorTitle = () => page.title();
    await page.goto(url);
    const thread = page.locator('.canvas-thread-popup');
    const footer = thread.locator('footer');
    await choose(page, footer, /Checkout review/);
    orca.state.openSecond = false;
    orca.state.libraryOpen = false;
    const refreshed = page.waitForResponse(targetsRoute);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect(scopedAgentTargetsSchema.parse((await (await refreshed).json()).data)).toMatchObject({ selectionState: 'stale' });
    await ui(trigger(footer)).toHaveAttribute('data-tooltip', /^(Выбрать тред|Choose thread)$/);
    await trigger(footer).click();
    await ui(picker(page).getByRole('radio')).toHaveCount(2);
    await ui(picker(page).getByText(/Checkout review.*(?:Адресат недоступен|Agent target unavailable)/)).toBeVisible();
    await explicitAgent(page, /Navigation review/).click();
    await ui(picker(page)).toBeHidden();
    await thread.getByRole('textbox').fill('Deliver the reply to the remaining chat');
    await (await setMode(page, footer, send)).click();
    await ui.poll(() => orca.sent.length).toBe(1);
    expect(orca.sent[0]?.args).toContain(botChats[0]?.id);
    expect(orca.sent[0]?.body).toContain('Deliver the reply to the remaining chat');
  } finally {
    try { await context.close(); }
    finally { await fx.close(); }
  }
});

test('the browser store ignores a legacy cross-copy pin and preserves the explicit correct choice across focus', async () => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run, uiDir: directory }, { DESIGN_T3_ENABLED: '0' });
  Object.assign(orca.state, { origin: fx.control(), designCopy: fx.workingCopyId, researchCopy: 'research-copy', focused: 'research' });
  const context = await browser.newContext({ userAgent: electron });
  try {
    const page = await context.newPage();
    orca.hooks.designEditorTitle = () => page.title();
    const wrong = { providerId: 'orca', instanceId: 'orca', targetRef: 'orca_session_id:' + secondBot.id };
    await page.addInitScript(({ id, destination }) => localStorage.setItem('helpra-design:orca-target:' + id,
      JSON.stringify({ destination, label: 'Research Home' })), { id: fx.workingCopyId, destination: wrong });
    const url = fx.control() + '/?' + new URLSearchParams({ workingCopyId: fx.workingCopyId, artboardId: board });
    await page.goto(url);
    const draft = await openDraft(page);
    await trigger(draft).click();
    await ui(picker(page).getByText(/Research Home/)).toHaveCount(0);
    await ui(picker(page).getByRole('radio')).toHaveCount(2);
    await ui(picker(page).getByRole('radio', { name: /Research/ })).toHaveCount(0);
    await explicitAgent(page, /Navigation review/).click();
    await ui(picker(page)).toBeHidden();
    for (const focused of ['design', 'research']) {
      orca.state.focused = focused;
      const refresh = page.waitForResponse(response => response.url().endsWith('/agent-targets')
        && response.request().headers()['cache-control'] === 'no-cache');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const data = scopedAgentTargetsSchema.parse((await (await refresh).json()).data);
      expect(data).toMatchObject({ selectionState: 'selected', selectedTarget: keyOfTarget(data.targets[0]!) });
      expect(data.selectedTarget).not.toEqual(wrong);
    }
    await draft.getByRole('textbox').fill('Send to the verified design copy');
    await (await setMode(page, draft, send)).click();
    await ui.poll(() => orca.sent.length).toBe(1);
    expect(orca.sent[0]).toContain(botChats[0]?.id);
  } finally {
    try { await context.close(); }
    finally { await fx.close(); }
  }
});

test('removes a browser-wide legacy pin in a fresh tab', async () => {
  const orca = multiOrcaFixture('bot');
  const fx = await agentFixture({ orcaCommand: orca.run, uiDir: directory }, { DESIGN_T3_ENABLED: '0' });
  Object.assign(orca.state, { origin: fx.control(), workingCopyId: fx.workingCopyId });
  const context = await browser.newContext({ userAgent: electron });
  try {
    const page = await context.newPage();
    orca.hooks.editorTitle = () => page.title();
    const saved = { providerId: 'orca', instanceId: 'orca', targetRef: 'orca_session_id:' + botChats[1]?.id };
    const storageKey = 'helpra-design:orca-target:' + fx.workingCopyId;
    await page.addInitScript(({ key, destination }) => {
      if (window.top === window && !localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify({ destination, label: 'Checkout review' }));
      }
    }, { key: storageKey, destination: saved });
    const targets = legacyEnrollment(page);
    await page.goto(fx.control() + '/?' + new URLSearchParams({ workingCopyId: fx.workingCopyId, artboardId: board }));
    const result = scopedAgentTargetsSchema.parse((await (await targets).json()).data);
    expect(result).toMatchObject({ selectionState: 'default', selectedTarget: { targetRef: 'orca_session_id:' + botChats[0]?.id } });
    await ui(trigger(await openDraft(page))).toHaveAccessibleDescription(/Navigation review/);
    expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).toBeNull();
  } finally {
    try { await context.close(); }
    finally { await fx.close(); }
  }
});
