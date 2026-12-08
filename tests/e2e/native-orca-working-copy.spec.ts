import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { agentContractHeader, agentDeliveryReceiptSchema, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { agentTargetKeySchema } from '../../src/contracts/agent-providers.js';
import { orcaBrowserContextHeader, orcaCurrentDeliveryHeader } from '../../src/contracts/orca-browser-context.js';
import { canvasTaskPath } from '../../src/contracts/canvas-task.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { addCommentToPool, canvasUrl, openComment, saveComment } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { expect, test } from './fixture.js';
import { contextSchema } from './schemas.js';

const own = { worktreeId: 'own-worktree', address: 'orca_session_id:Own', displayName: 'Own chat', paneKey: 'own:leaf' };
const foreign = { worktreeId: 'foreign-worktree', address: 'orca_session_id:Foreign', displayName: 'Foreign chat', paneKey: 'foreign:leaf' };
const agents = [own, foreign];
const copies = new Map<string, string>();
const delivered: string[] = [];
let origin = '';
const interruptions = ['competing terminal', 'partial terminals', 'partial desktop', 'conflicting pane', 'conflicting session'] as const;
const extraPlacementIssues = ['conflicting terminal', 'multiple placements'] as const;
let topology: 'complete' | 'closed chat' | typeof interruptions[number] | typeof extraPlacementIssues[number] = 'complete';
let browserFocus: string | undefined;
let foreignChatOpen = true;

test.use({
  userAgent: 'Mozilla/5.0 Chrome/140 Electron/36.0',
  orcaCommand: async ({}, use) => use(async ([resource, action, target, ...args]) => {
    if (resource === 'worktree') return { truncated: topology === 'partial desktop', worktrees: agents.map(agent => ({
      worktreeId: agent.worktreeId, isActive: agent === foreign, agents: topology === 'competing terminal' && agent === foreign
        ? [{ paneKey: 'terminal:leaf', displayName: 'Competing terminal' }] : agent === own || foreignChatOpen ? [agent] : [],
      ...(topology === 'closed chat' ? { bot: agent.displayName, botHome: true } : {}),
    })) };
    if (resource === 'tab') return { tabs: agents.map(agent => ({
      worktreeId: agent.worktreeId,
      active: browserFocus === undefined ? agent === (topology === 'closed chat' ? own : foreign) : browserFocus === agent.worktreeId,
      loaded: true,
      url: origin + '/?workingCopyId=' + copies.get(agent.worktreeId),
    })) };
    if (resource === 'terminal') return { truncated: topology === 'partial terminals', terminals: topology === 'competing terminal' ? [{
      worktreeId: foreign.worktreeId, tabId: 'terminal', leafId: 'leaf', handle: 'term_competing', connected: true, writable: true,
    }] : [] };
    if (resource === 'bot' && action === 'chats') {
      const home = { id: 'Own', title: 'Home', home: true, closed: false };
      const closed = { id: 'Foreign', title: 'Closed chat', home: false, closed: true };
      const chats = args[0] === own.displayName ? [home] : topology === 'closed chat' && args.includes('--all') ? [closed] : [];
      return { bot: args[0], chats };
    }
    if (resource === 'agent') return { places: agents.filter(agent => agent.address === target).flatMap(agent => {
      const placement = {
        worktreeId: agent.worktreeId,
        paneKey: agent === foreign && topology === 'conflicting pane' ? 'wrong:leaf' : agent.paneKey,
        orcaSessionId: agent === foreign && topology === 'conflicting session' ? 'Different' : target?.split(':')[1],
        kind: 'chat', state: 'idle',
      };
      if (agent !== foreign) return [placement];
      if (topology === 'conflicting terminal') return [{ ...placement, kind: 'terminal', paneKey: 'terminal:leaf' }];
      if (topology === 'multiple placements') return [placement, { ...placement, paneKey: 'second:leaf' }];
      return [placement];
    }) };
    if (resource === 'orchestration' && action === 'send') {
      delivered.push(args[args.indexOf('--to') + 1] ?? '');
      return { messageId: 'fixture-send' };
    }
    throw new Error('Unexpected Orca command');
  }),
});

function legacyHeaders(headers: Record<string, string>) {
  delete headers[orcaBrowserContextHeader];
  delete headers[orcaCurrentDeliveryHeader];
  return headers;
}

test.beforeEach(async ({ design, page }) => {
  // These scenarios exercise the original native transport with older Orca tab listings.
  // The per-page protocol and new Current intent are covered in orca-native-current.spec.ts.
  await page.route('**/api/**', route => route.continue({ headers: legacyHeaders(route.request().headers()) }));
  const other = await design.client.operation('design_create_project', {
    operationId: randomUUID(), name: 'Separate canvas', template: 'empty',
  }, contextSchema);
  origin = design.controlOrigin;
  copies.clear();
  copies.set(own.worktreeId, design.workingCopyId).set(foreign.worktreeId, other.workingCopyId);
  delivered.length = 0;
  topology = 'complete';
  browserFocus = undefined;
  foreignChatOpen = true;
});

const deliveryModes = ['comment', 'pool'] as const;
for (const { mode, interruption } of deliveryModes.flatMap(mode =>
  [...interruptions, ...(mode === 'comment' ? extraPlacementIssues : [])].map(interruption => ({ mode, interruption })))) {
  test(`${interruption} blocks automatic native ${mode} delivery and still allows an explicit choice`, async ({ page, design }) => {
    const native: string[] = [];
    await installHost(page, 'dark', 'en', async payload => {
      native.push(payload.targetAgentId);
      return { delivered: true };
    }, 'orca', { id: own.address, name: 'Native default' });
    const list = page.waitForResponse(res => res.url().endsWith('/agent-targets') && res.request().method() === 'GET' && res.ok());
    await page.goto(canvasUrl(design));
    expect(z.object({ data: scopedAgentTargetsSchema }).parse(await (await list).json()).data.selectedTarget?.targetRef).toBe(own.address);

    const composer = await openComment(page);
    const note = 'Keep queued work when automatic Orca ownership changes';
    await composer.getByRole('textbox').fill(note);
    const poolSend = page.locator('.comment-pool-segment > button');
    if (mode === 'pool') {
      await addCommentToPool(page, composer);
      await expect(poolSend).toHaveAttribute('aria-disabled', 'false');
    } else await expect(composer.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    expect(native).toEqual([]);
    const task = canvasTaskPath(design.workingCopyId);
    const posting = page.waitForResponse(res => res.request().method() === 'POST' &&
      res.url().endsWith(mode === 'pool' ? task : '/dispatch-agent'));
    if (!interruption.startsWith('partial')) copies.set(foreign.worktreeId, design.workingCopyId);
    topology = interruption;
    if (mode === 'pool') await poolSend.click();
    else await saveComment(page, composer, note, 'send');

    const response = await posting;
    if (mode === 'pool') {
      expect(response.status()).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'agent_unavailable' } });
      await expect(poolSend).toHaveText('1');
    } else {
      expect(response.status()).toBe(200);
      const result = z.object({ data: z.object({ dispatch: agentDeliveryReceiptSchema, payload: z.undefined().optional() }) });
      expect(result.parse(await response.json()).data.dispatch.delivery).toMatchObject({
        phase: 'settled', status: 'failed', code: 'target_unavailable',
      });
    }
    expect(native).toEqual([]);
    expect(delivered).toEqual([]);

    const firstRequest = response.request();
    const session = await firstRequest.headerValue(uiSessionHeader);
    if (!session) throw new Error('Missing native browser session');
    const headers = { [uiSessionHeader]: session, [agentContractHeader]: '2', 'User-Agent': 'Mozilla/5.0 Chrome/140 Electron/36.0' };
    const targetPath = '/api/working-copies/' + design.workingCopyId + '/agent-targets';
    const state = z.object({ data: scopedAgentTargetsSchema }).parse(await (await design.client.request(targetPath, undefined, headers)).json()).data;
    if (interruption === 'competing terminal') {
      expect(state).toMatchObject({ selectionState: 'default', selectedTarget: { targetRef: 'term_competing' } });
    } else {
      expect(state.selectionState).toBe('none');
      expect(state.providers).toContainEqual({ providerId: 'orca', state: 'discovery_failed' });
    }
    const destination = { providerId: 'host', instanceId: 'orca-host', targetRef: own.address };
    const selection = await design.client.request(targetPath + '/select',
      { destination, expectedSelectionVersion: state.selectionVersion }, headers);
    expect(selection.ok).toBe(true);
    const original = z.object({ destination: agentTargetKeySchema }).passthrough().parse(firstRequest.postDataJSON());
    expect(original.destination).toEqual(destination);
    const retried = await design.client.request(new URL(response.url()).pathname,
      mode === 'pool' ? { ...original, operationId: randomUUID() } : { ...original, retry: true }, headers);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ data: { payload: { targetAgentId: own.address } } });
  });
}

test('Retry uses the original pinned native Orca chat after switching to another Current chat', async ({ page, design }) => {
  copies.set(foreign.worktreeId, design.workingCopyId);
  browserFocus = foreign.worktreeId;
  foreignChatOpen = false;
  const native: string[] = [];
  await installHost(page, 'dark', 'en', async payload => {
    native.push(payload.targetAgentId);
    return { delivered: native.length === 2 };
  }, 'orca', { id: own.address, name: own.displayName });

  await page.goto(canvasUrl(design));
  const indicator = page.getByTestId('ide-status-indicator');
  const picker = page.getByTestId('ide-picker-popover');
  const group = picker.getByRole('radiogroup', { name: 'Agents', exact: true });
  await indicator.click();
  await expect(group.getByRole('radio', { name: 'Current', checked: true, exact: true })).toBeVisible();
  const manual = group.getByRole('radio', { name: 'Orca · ' + own.displayName, exact: true });
  const selecting = page.waitForResponse(response => response.url().endsWith('/agent-targets/select') && response.ok());
  await manual.click();
  expect(await (await selecting).json()).toMatchObject({ data: { selectedTarget: { providerId: 'host', targetRef: own.address } } });
  await expect(manual).toHaveAttribute('aria-checked', 'true');
  await indicator.click();

  await saveComment(page, await openComment(page), 'Keep this comment addressed to the original Orca chat', 'send');
  const discussion = page.locator('.canvas-thread-popup');
  const retry = discussion.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  expect(native).toEqual([own.address]);

  foreignChatOpen = true;
  await indicator.click();
  const current = group.getByRole('radio', { name: 'Current · ' + foreign.displayName, exact: true });
  await current.click();
  await expect(current).toHaveAttribute('aria-checked', 'true');
  await indicator.click();

  const retried = page.waitForResponse(response => response.url().endsWith('/dispatch-agent') && response.request().method() === 'POST');
  await retry.click();
  expect(await (await retried).json()).toMatchObject({ data: {
    explicitNativeRetry: true, attempt: 2, payload: { targetAgentId: own.address },
  } });
  await expect(discussion.locator('[data-delivery-status="delivered"]')).toBeVisible();
  expect(native).toEqual([own.address, own.address]);
  expect(delivered).toEqual([]);
});

test('a closed pane in another exact worktree still lets the CLI deliver to the verified Home', async ({ page, design }) => {
  const native: string[] = [];
  topology = 'closed chat';
  copies.set(foreign.worktreeId, design.workingCopyId);
  await installHost(page, 'dark', 'en', async payload => {
    native.push(payload.targetAgentId);
    return { delivered: true };
  }, 'orca', { id: own.address, name: 'Verified native Home' });
  const listed = page.waitForResponse(res => res.url().endsWith('/agent-targets') && res.request().method() === 'GET' && res.ok());
  await page.goto(canvasUrl(design));
  const { data } = z.object({ data: scopedAgentTargetsSchema }).parse(await (await listed).json());
  expect(data).toMatchObject({ selectionState: 'default', selectedTarget: { targetRef: own.address } });
  expect(data.targets.map(target => target.targetRef)).toEqual([own.address]);
  const composer = await openComment(page);
  const note = 'Deliver to the only verified native Home';
  await composer.getByRole('textbox').fill(note);
  await expect(composer.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  await saveComment(page, composer, note, 'send');
  await expect.poll(() => delivered).toEqual(['bot:' + own.displayName]);
  expect(native).toEqual([]);
});

test('the canvas checks and sends to its verified Orca chat while the native host is active in another copy', async ({ page, design }) => {
  const native: string[] = [];
  await installHost(page, 'dark', 'en', async payload => {
    native.push(payload.targetAgentId);
    return { delivered: true };
  }, 'orca', { id: foreign.address, name: foreign.displayName });
  const response = page.waitForResponse(res => res.url().endsWith('/agent-targets') && res.request().method() === 'GET' && res.ok());
  await page.goto(canvasUrl(design));
  const { data } = z.object({ data: scopedAgentTargetsSchema }).parse(await (await response).json());
  expect(data.targets.map(target => target.targetRef)).toEqual([own.address]);
  expect(data.selectedTarget?.targetRef).toBe(own.address);
  await page.getByTestId('ide-status-indicator').click();
  const picker = page.getByTestId('ide-picker-popover');
  await expect(picker.getByRole('radio', { name: 'Orca', exact: true })).toHaveCount(0);
  const group = picker.getByRole('radiogroup', { name: 'Agents', exact: true });
  await expect(group.getByRole('radio', { name: 'Current · ' + own.displayName, checked: true })).toBeVisible();
  await expect(group.getByRole('radio', { name: foreign.displayName })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await saveComment(page, await openComment(page), 'Deliver only to this canvas', 'send');
  await expect.poll(() => delivered).toEqual([own.address]);
  expect(native).toEqual([]);
});

test('the CLI can deliver to the verified host chat until its worktree changes working copy', async ({ page, design }) => {
  const native: string[] = [];
  await installHost(page, 'dark', 'en', async payload => {
    native.push(payload.targetAgentId);
    return { delivered: true };
  }, 'orca', { id: own.address, name: 'Verified native chat' });
  await page.goto(canvasUrl(design));
  await page.getByTestId('ide-status-indicator').click();
  const picker = page.getByTestId('ide-picker-popover');
  await expect(picker.getByRole('radio', { name: /^Current · /, checked: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await saveComment(page, await openComment(page), 'Send to the verified native chat', 'send');
  await expect.poll(() => delivered).toEqual([own.address]);

  const second = await openComment(page, 'Explore the product');
  const note = 'Keep this comment in the original copy';
  await second.getByRole('textbox').fill(note);
  await expect(second.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  const newCopy = copies.get(foreign.worktreeId);
  if (!newCopy) throw new Error('Missing other working copy');
  copies.set(own.worktreeId, newCopy);
  const dispatch = page.waitForResponse(res => res.url().endsWith('/dispatch-agent') && res.request().method() === 'POST');
  await saveComment(page, second, note, 'send');
  const envelope = z.object({ data: z.object({ dispatch: agentDeliveryReceiptSchema, payload: z.undefined().optional() }) });
  expect(envelope.parse(await (await dispatch).json()).data.dispatch.delivery).toMatchObject({
    phase: 'settled', status: 'failed', code: 'target_unavailable',
  });
  expect(native).toEqual([]);
  expect(delivered).toEqual([own.address]);
});

for (const mode of deliveryModes) {
  for (const nextFocus of ['another bot', 'none'] as const) {
    test(`the automatic ${mode} uses CLI when Orca focus changes to ${nextFocus} before its HTTP response arrives`, async ({ page, design }) => {
      browserFocus = own.worktreeId;
      const native: string[] = [];
      await installHost(page, 'dark', 'en', async payload => {
        native.push(payload.targetAgentId);
        return { delivered: true };
      }, 'orca', { id: own.address, name: own.displayName });

      const first = page.waitForResponse(res => res.url().endsWith('/agent-targets') && res.ok());
      await page.goto(canvasUrl(design));
      expect(z.object({ data: scopedAgentTargetsSchema }).parse(await (await first).json()).data.selectedTarget?.targetRef).toBe(own.address);
      const composer = await openComment(page);
      const note = 'Use the verified current CLI recipient';
      await composer.getByRole('textbox').fill(note);
      const pool = page.locator('.comment-pool-segment > button');
      if (mode === 'pool') await addCommentToPool(page, composer);
      const path = mode === 'pool' ? canvasTaskPath(design.workingCopyId) : '/dispatch-agent';
      let arrived!: (result: { ok: boolean; body: unknown }) => void;
      let release!: () => void;
      const dispatched = new Promise<{ ok: boolean; body: unknown }>(resolve => { arrived = resolve; });
      const heldResponse = new Promise<void>(resolve => { release = resolve; });
      const isDelivery = (url: URL) => url.pathname.endsWith(path);
      await page.route(isDelivery, async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch({ headers: legacyHeaders(route.request().headers()) });
        arrived({ ok: response.ok(), body: await response.json() });
        await heldResponse;
        await route.fulfill({ response });
      });
      const deliveredResponse = page.waitForResponse(res => isDelivery(new URL(res.url())) && res.request().method() === 'POST');
      try {
        if (mode === 'pool') await pool.click();
        else await saveComment(page, composer, note, 'send');
        const { ok, body } = await dispatched;
        const envelope = z.object({ data: z.object({ dispatch: agentDeliveryReceiptSchema, payload: z.undefined().optional() }) });
        expect(ok).toBe(true);
        expect(envelope.parse(body).data.dispatch).toMatchObject({
          destination: { providerId: 'host', instanceId: 'orca-host', targetRef: own.address },
          delivery: { phase: 'settled', status: 'accepted' },
        });
        expect(delivered).toEqual([own.address]);
        copies.set(foreign.worktreeId, design.workingCopyId);
        browserFocus = nextFocus === 'none' ? 'unrelated' : foreign.worktreeId;
        const fresh = page.waitForResponse(res => res.url().endsWith('/agent-targets') &&
          res.request().headers()['cache-control'] === 'no-cache' && res.ok());
        await page.getByTestId('ide-status-indicator').click();
        expect(z.object({ data: scopedAgentTargetsSchema }).parse(await (await fresh).json()).data).toMatchObject(nextFocus === 'none'
          ? { selectedTarget: null, selectionState: 'none' }
          : { selectedTarget: { targetRef: foreign.address }, selectionState: 'default' });
        release();
        await deliveredResponse;
        if (mode === 'pool') await expect(pool).toHaveCount(0);
        else await expect(page.locator('.canvas-thread-popup')).toContainText('Sent');
        expect(delivered).toEqual([own.address]);
        expect(native).toEqual([]);
      } finally { release(); }
    });
  }
}
