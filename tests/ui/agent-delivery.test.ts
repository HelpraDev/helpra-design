import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { agentDeliveryReceiptSchema, type ScopedAgentTargets } from '../../src/contracts/agent-delivery.js';
import { type AgentTarget } from '../../src/contracts/agent-providers.js';
import { DesignClient } from '../../src/ui/api.js';
import { deliveryStore } from '../../src/ui/agentDeliveryStore.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { dispatchSaved, sendCreatedComment } from '../../src/ui/agentDelivery.js';
import { sendCanvasTask } from '../../src/ui/canvasTaskDelivery.js';
import { setup } from '../review/fixture.js';
import { rm } from 'node:fs/promises';
import { sessionIdePreference } from '../../src/ui/sessionIdePreference.js';
import { AgentTargetPicker, type AgentDelivery } from '../../src/ui/AgentTargetPicker.js';
import { ConnectionPicker } from '../../src/ui/ConnectionPicker.js';
import { currentCommentReceipt, deliveryFailureKey, watchCommentReceipt } from '../../src/ui/commentDeliveryFailures.js';

const destination: AgentTarget = {
  providerId: 't3code', instanceId: 'default-fixture', targetRef: 't3code:thread:thread-fixture', label: 'T3 thread',
  project: { label: 'Fixture', match: 'exact' }, environment: { label: 'Fixture', locality: 'same-host' }, transport: 'local-cli',
  state: 'ready', selectable: true, capabilities: { mode: 'push', imageModes: ['local-path'], idempotentDispatch: false, receiptLookup: false },
};
const data = (selected: boolean, selectionVersion = 0): ScopedAgentTargets => ({
  schemaVersion: 2, providers: [{ providerId: 't3code', state: 'ready' }], targets: [destination],
  requested: true, selectionVersion, selectedTarget: selected ? keyOfTarget(destination) : null, selectionState: selected ? 'selected' : 'none',
});
const success = (value: unknown) => Response.json({ ok: true, data: value });
const client = () => new DesignClient('', 'http://localhost:4000');
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it.each(['human', 'agent'] as const)('sends the original message from a retried create with a concurrent %s reply', async author => {
  const fixture = await setup();
  try {
    const input = { ...fixture.input, submissionId: crypto.randomUUID() };
    const original = await fixture.service.createThread(input, 'human');
    await fixture.service.replyThread({
      workingCopyId: input.workingCopyId, threadId: original.id, expectedThreadVersion: 1, body: 'Concurrent reply',
    }, author);
    const recovered = await fixture.service.createThread(input, 'human');
    expect(recovered.messages).toHaveLength(2);
    expect(recovered.messages[1]?.author).toBe(author);
    const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: false, error: { code: 'missing_reference', message: 'Fixture response' } }, { status: 404 }));
    await sendCreatedComment(client(), input.workingCopyId, recovered, { version: 2, destination: keyOfTarget(destination) });
    expect(network).toHaveBeenCalledOnce();
    expect(JSON.parse(String(network.mock.calls[0]?.[1]?.body))).toMatchObject({ messageId: original.messages[0]?.id });
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

function orcaDeliveryFixture() {
  const reviewer: AgentTarget = { ...destination, providerId: 'orca', instanceId: 'orca', targetRef: 'orca_session_id:Reviewer', label: 'Reviewer' };
  const designer: AgentTarget = { ...reviewer, providerId: 'host', instanceId: 'orca-host', targetRef: 'orca_session_id:Designer',
    label: 'Designer', transport: 'host-bridge' };
  const delivery: AgentDelivery = {
    protocol: 2, data: { ...data(true), providers: [{ providerId: 'orca', state: 'ready' }], targets: [reviewer], selectedTarget: keyOfTarget(reviewer) },
    targets: [designer, reviewer], connectedTargets: [designer, reviewer], target: reviewer, current: undefined,
    t3: undefined, hasT3: false, orcaDiscoveryIncomplete: false, available: true, checked: true, selecting: false, personal: false, local: true,
    sessionIde: 'orca', watchPicker: undefined, followCurrent: undefined, prepareSend: () => undefined, refresh: () => undefined,
    select: async () => {}, bind: async () => {}, setRequested: () => undefined,
  };
  return { delivery, designer, reviewer };
}

it('labels the selected Orca chat when the other chat is represented by the native host', () => {
  const { delivery, designer, reviewer } = orcaDeliveryFixture();
  const markup = renderToStaticMarkup(createElement(AgentTargetPicker, { delivery }));
  expect(markup).toContain('<span class="agent-target-label">Orca · Reviewer</span>');
  const header = renderToStaticMarkup(createElement(ConnectionPicker, {
    delivery, empty: 'No IDE',
  }));
  expect(header.match(/role="radiogroup"/g)).toHaveLength(1);
  expect(header).toMatch(/role="radiogroup" aria-label="(?:Агенты|Agents)"/);
  const agentGroup = /role="radiogroup" aria-label="(?:Агенты|Agents)"[^>]*>([\s\S]*?)<\/section>/.exec(header)?.[1];
  const checked = agentGroup?.match(/<button[^>]+aria-checked="true"[^>]*>[\s\S]*?<\/button>/g);
  expect(checked).toHaveLength(1);
  expect(checked?.[0]).toContain('>Orca · Reviewer</span>');
  expect(header).not.toMatch(/\btitle=|<select[\s>]/);
  const sameName = { ...designer, label: reviewer.label };
  const duplicate = renderToStaticMarkup(createElement(ConnectionPicker, {
    delivery: { ...delivery, targets: [sameName, reviewer] }, empty: 'No IDE',
  }));
  expect(duplicate).toContain('Reviewer · Fixture · Designer');
  expect(duplicate).toContain('Reviewer · Fixture · Reviewer');
});

it('lists chatless IDEs alongside Orca chats using their own labels', () => {
  const { delivery, reviewer } = orcaDeliveryFixture();
  const cursor: AgentTarget = { ...reviewer, providerId: 'host', instanceId: 'desktop-host', targetRef: 'cursor',
    label: 'Cursor', capabilities: { ...reviewer.capabilities, mode: 'current-task' } };
  const vscode: AgentTarget = { ...cursor, providerId: 'vscode-cline', instanceId: 'cline', targetRef: 'vscode', label: 'VS Code' };
  const html = renderToStaticMarkup(createElement(ConnectionPicker, {
    delivery: { ...delivery, targets: [reviewer, cursor, vscode] }, empty: '',
  }));
  expect(html.match(/role="radiogroup"/g)).toHaveLength(1);
  expect(html.match(/role="radio"/g)).toHaveLength(3);
  for (const label of ['Orca · Reviewer', 'Cursor', 'VS Code']) {
    expect(html).toContain('class="connection-picker-name">' + label + '</span>');
  }
});

it.each([
  { connected: true, tone: 'detected', tooltip: 'Orca · Reviewer' },
  { connected: false, tone: 'offline', tooltip: 'Нет подключения' },
])('renders a dot-only dialog trigger with status and DS tooltip when connected=$connected', ({ connected, tone, tooltip }) => {
  const { delivery: fixture } = orcaDeliveryFixture();
  const delivery = connected ? fixture : { ...fixture, target: undefined, targets: [], available: false };
  const markup = renderToStaticMarkup(createElement(AgentTargetPicker, { delivery, dot: true }));
  expect(markup).toContain(`class="service-dot ${tone}"`);
  expect(markup).toContain(`data-tooltip="${tooltip}"`);
  expect(markup).toContain('aria-haspopup="dialog"');
  expect(markup).toContain('aria-expanded="false"');
  expect(markup).not.toMatch(/\stitle=|agent-target-label/);
});

it('shares polling within one client and scope, ignores a stale read and isolates other scopes', async () => {
  const api = client();
  let reply: ((response: Response) => void) | undefined;
  const stale = new Promise<Response>(resolve => { reply = resolve; });
  let pendingRead = false;
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'POST') return success(data(true, 1));
    return pendingRead ? stale : success(data(false));
  });
  const store = deliveryStore(api, 'one');
  expect(deliveryStore(api, 'one')).toBe(store);
  expect(deliveryStore(api, 'two')).not.toBe(store);
  expect(deliveryStore(client(), 'one')).not.toBe(store);
  const release = store.subscribe(() => undefined);
  const releaseOther = store.subscribe(() => undefined);
  try {
    await vi.waitFor(() => expect(store.snapshot().protocol).toBe(2));
    expect(fetcher).toHaveBeenCalledTimes(1);
    pendingRead = true;
    const before = store.refresh();
    await store.select(keyOfTarget(destination));
    expect(store.snapshot().data.selectedTarget).toEqual(keyOfTarget(destination));
    reply?.(success(data(false, 0)));
    await before;
    expect(store.snapshot().data.selectionVersion).toBe(1);
  } finally { release(); releaseOther(); }
});

it('lets the composer join the pending header discovery without restarting it', async () => {
  let finish!: (value: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = vi.spyOn(globalThis, 'fetch').mockReturnValue(response);
  const store = deliveryStore(client(), 'header-discovery');
  const closeHeader = store.subscribeWithoutPolling(() => {});
  const closeComposer = store.subscribe(() => {});
  try {
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    finish(success(data(true)));
    await vi.waitFor(() => expect(store.snapshot().data.selectedTarget).toEqual(keyOfTarget(destination)));
  } finally { closeComposer(); closeHeader(); }
});

it('rechecks Orca when an idle canvas regains focus and stops after unsubscribing', async () => {
  const surface = new EventTarget();
  vi.stubGlobal('window', surface);
  const orca: AgentTarget = { ...destination, providerId: 'orca', instanceId: 'orca', targetRef: 'term_fixture' };
  const unavailable: ScopedAgentTargets = { ...data(false), providers: [{ providerId: 'orca', state: 'no_threads' }], targets: [] };
  const available: ScopedAgentTargets = { ...data(false), providers: [{ providerId: 'orca', state: 'ready' }], targets: [orca] };
  const network = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(success(unavailable)).mockResolvedValue(success(available));
  const store = deliveryStore(client(), 'focused-canvas');
  const stop = store.subscribeWithoutPolling(() => {});
  try {
    await vi.waitFor(() => expect(store.snapshot().protocol).toBe(2));
    expect(store.snapshot().data.targets).toEqual([]);
    surface.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(store.snapshot().data.targets).toEqual([orca]));
  } finally {
    stop();
    surface.dispatchEvent(new Event('focus'));
    vi.unstubAllGlobals();
  }
  expect(network).toHaveBeenCalledTimes(2);
});

it('coalesces focus during an in-flight discovery into one follow-up read', async () => {
  const surface = new EventTarget();
  vi.stubGlobal('window', surface);
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const network = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(pending).mockResolvedValueOnce(success(data(true)));
  const store = deliveryStore(client(), 'focus-during-read');
  const stop = store.subscribeWithoutPolling(() => {});
  try {
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(1));
    surface.dispatchEvent(new Event('focus'));
    surface.dispatchEvent(new Event('focus'));
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    finish(success(data(false)));
    await vi.waitFor(() => expect(store.snapshot().data.selectedTarget).toEqual(keyOfTarget(destination)));
    expect(network).toHaveBeenCalledTimes(2);
    expect(new Headers(network.mock.calls[1]?.[1]?.headers).get('Cache-Control')).toBe('no-cache');
  } finally { stop(); vi.unstubAllGlobals(); }
});

it('carries a queued focus refresh into a request that supersedes the in-flight discovery', async () => {
  const surface = new EventTarget();
  vi.stubGlobal('window', surface);
  const api = new DesignClient('', 'http://localhost:4014');
  let finish!: (value: Response) => void;
  const held = new Promise<Response>(resolve => { finish = resolve; });
  const network = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(held).mockResolvedValueOnce(success(data(true)));
  const store = deliveryStore(api, 'focus-and-preference');
  const stop = store.subscribeWithoutPolling(() => {});
  try {
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    surface.dispatchEvent(new Event('focus'));
    sessionIdePreference(api).select('t3code');
    await vi.waitFor(() => expect(store.snapshot().sessionIde).toBe('t3code'));
    expect(network.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(new Headers(network.mock.calls[1]?.[1]?.headers).get('Cache-Control')).toBe('no-cache');
    expect(network).toHaveBeenCalledTimes(2);
  } finally {
    finish(success(data(false)));
    stop();
    vi.unstubAllGlobals();
  }
});

it.each(['none', 'detected'] as const)('keeps legacy desktop status %s separate from incomplete discovery', async status => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(success({
    status, discoveryIncomplete: true, selectedIdeId: null, activeIdeTargets: [],
  }));
  const store = deliveryStore(client());
  const stop = store.subscribeWithoutPolling(() => {});
  try {
    await vi.waitFor(() => expect(store.snapshot().protocol).toBe(1));
    expect(store.snapshot().data.providers).toEqual([{ providerId: 'orca', state: 'discovery_failed', runtimeDetected: status === 'detected' }]);
    expect(store.snapshot().data.selectedTarget).toBeNull();
  } finally { stop(); }
});

it('requires a choice in the legacy unscoped list and keeps the selected recipient on refresh', async () => {
  const terminals = ['term_designer', 'term_reviewer'];
  const legacy = (refs: string[]) => success({
    status: 'detected', selectedIdeId: 'orca', activeIdeTargets: refs.map(targetRef => ({
      ideId: 'orca', ideLabel: 'Orca', isSelectedForSession: true, hasOpenAgent: true, currentAgent: { targetRef, agentName: targetRef },
    })),
  });
  const network = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('{}', { status: 404 })).mockResolvedValueOnce(legacy(terminals.slice(0, 1)))
    .mockResolvedValueOnce(legacy(terminals)).mockResolvedValueOnce(legacy(terminals.slice(1)))
    .mockResolvedValueOnce(legacy(terminals));
  const store = deliveryStore(client(), 'unscoped-legacy');
  const stop = store.subscribeWithoutPolling(() => {});
  try {
    await vi.waitFor(() => expect(store.snapshot().protocol).toBe(1));
    expect(store.snapshot().data.selectedTarget).toBeNull();
    const target = store.snapshot().data.targets[0];
    if (!target) throw new Error('Missing legacy recipient');
    const key = keyOfTarget(target);
    await store.select(key);
    await store.refresh(true);
    expect(store.snapshot().data).toMatchObject({ selectedTarget: key, selectionState: 'selected' });
    await store.refresh(true);
    expect(store.snapshot().data).toMatchObject({ selectedTarget: key, selectionState: 'stale' });
    await store.refresh(true);
    expect(store.snapshot().data).toMatchObject({ selectedTarget: key, selectionState: 'selected' });
    expect(network.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  } finally { stop(); }
});

it.each(['local', 'external'] as const)('confirms empty target discovery in %s mode', async mode => {
  const api = client();
  api.useIdentity({ actor: 'human', mode, authMode: mode === 'local' ? 'trusted_local' : 'external_session',
    previewOrigin: 'http://localhost:4001', operations: [] });
  const empty = { ...data(false, 1), providers: [], targets: [] };
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(success(data(true)));
  const store = deliveryStore(api, 'transient-discovery');
  const close = store.subscribeWithoutPolling(() => {});
  try {
    await vi.waitFor(() => expect(store.snapshot().data.targets).toEqual([destination]));
    fetcher.mockImplementation(async () => success(empty));
    await store.refresh();
    expect(store.snapshot().data.targets).toEqual([]);
    expect(store.snapshot().retainedTargets).toEqual(mode === 'local' ? [destination] : undefined);
    await store.refresh();
    expect(store.snapshot().retainedTargets).toBeUndefined();
  } finally { close(); }
});

it('negotiates down for a missing read route and never resends a v2 write using v1', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (init?.method === 'POST') return Response.json({ ok: false, error: { code: 'missing_reference', message: 'Missing' } }, { status: 404 });
    if (String(url).includes('/working-copies/')) return new Response('{}', { status: 404 });
    return success({ status: 'none', selectedIdeId: null, activeIdeTargets: [] });
  });
  const api = client();
  const store = deliveryStore(api, 'legacy-copy');
  const stop = store.subscribe(() => undefined);
  try {
    await vi.waitFor(() => expect(store.snapshot().protocol).toBe(1));
    await expect(dispatchSaved(api, 'legacy-copy', 'thread', 'message', 2, { version: 2, destination: keyOfTarget(destination) })).rejects.toThrow();
    const writes = network.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(new Headers(writes[0]?.[1]?.headers).get('X-Helpra-Agent-Contract')).toBe('2');
  } finally { stop(); }
});

it('returns a T3 receipt without invoking the native host', async () => {
  const api = client();
  const bridge = vi.fn();
  Object.defineProperty(api, 'host', { value: { bridge: { sendToAgent: bridge } } });
  const receipt = agentDeliveryReceiptSchema.parse({
    schemaVersion: 2, dispatchId: 'dsp_' + '0'.repeat(32), messageId: 'message', updatedAt: new Date().toISOString(),
    destination: keyOfTarget(destination), targetLabel: 'Fixture', attempt: 1,
    delivery: { phase: 'settled', status: 'queued', retryable: false },
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(success({ dispatch: receipt }));
  await expect(dispatchSaved(api, 'copy', 'thread', 'message', 2, { version: 2, destination: keyOfTarget(destination) }))
    .resolves.toEqual(receipt);
  expect(bridge).not.toHaveBeenCalled();
});

it.each([
  ['comment', 'another chat'], ['pool', 'another chat'],
  ['comment', 'none'], ['pool', 'none'],
] as const)('rejects a delayed legacy native %s response after discovery changes to %s', async (mode, next) => {
  const api = client();
  const { designer, reviewer } = orcaDeliveryFixture();
  const designerCli: AgentTarget = { ...reviewer, targetRef: designer.targetRef };
  const destination = keyOfTarget(designer);
  const bridge = vi.fn(async () => ({ delivered: true }));
  Object.defineProperty(api, 'host', { value: { bridge: { sendToAgent: bridge }, snapshot: () => ({
    host: 'orca', capabilities: { sendToAgent: true }, activeAgent: { id: designer.targetRef },
  }) } });
  let state: ScopedAgentTargets = { ...data(false), targets: [designerCli, reviewer], selectionState: 'default',
    selectedTarget: keyOfTarget(designerCli) };
  const dispatchId = 'dsp_' + '1'.repeat(32);
  let release!: () => void;
  const heldResponse = new Promise<void>(resolve => { release = resolve; });
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (String(url).endsWith('/agent-targets')) return success(state);
    if (String(url).endsWith('/result')) return success({
      dispatchId, status: 'failed', targetId: 'host-bridge', targetName: 'Orca', updatedAt: new Date().toISOString(),
    });
    await heldResponse;
    return success({ dispatch: {
      schemaVersion: 2, dispatchId, messageId: 'message', updatedAt: new Date().toISOString(), destination,
      targetLabel: 'Designer', attempt: 1, delivery: { phase: 'sending' },
    }, payload: { schemaVersion: 1, host: 'orca', targetAgentId: designer.targetRef, dispatchId }, attempt: 1 });
  });
  const store = deliveryStore(api, 'copy');
  const stop = store.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(store.snapshot().data.selectedTarget).toEqual(keyOfTarget(designerCli)));
    const sending = mode === 'comment' ? dispatchSaved(api, 'copy', 'thread', 'message', 2, { version: 2, destination })
      : sendCanvasTask(api, 'copy', { destination, operationId: 'operation', canvasId: 'canvas', expectedRevision: 'revision',
        threads: [{ threadId: 'thread', expectedThreadVersion: 1 }] }, 'auto');
    state = { ...state, selectedTarget: next === 'none' ? null : keyOfTarget(reviewer),
      selectionState: next === 'none' ? 'none' : 'default' };
    await store.refresh(true);
    release();
    await sending;
    expect(bridge).not.toHaveBeenCalled();
    const ack = network.mock.calls.find(([url]) => String(url).endsWith('/result'));
    expect(JSON.parse(String(ack?.[1]?.body))).toEqual({ delivered: false, attempt: 1 });
  } finally { release(); stop(); }
});

it('reconciles a single slow pool send after the POST times out', async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  const api = client();
  const operationId = crypto.randomUUID();
  const task = { destination: keyOfTarget(destination), operationId, canvasId: 'canvas', expectedRevision: 'revision',
    threads: [{ threadId: 'thread', expectedThreadVersion: 1 }] };
  const accepted = { phase: 'settled', status: 'accepted', retryable: false } as const;
  const dispatch = { schemaVersion: 2, dispatchId: 'dsp_' + '4'.repeat(32), messageId: operationId, updatedAt: new Date().toISOString(),
    destination: task.destination, targetLabel: 'Fixture', attempt: 1, delivery: accepted };
  let posts = 0;
  let deliveries = 0;
  let pendingReads = 0;
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/canvas-tasks') && init?.signal) {
      posts++;
      setTimeout(() => { deliveries++; }, 13 * 2500);
      const signal = init.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    expect(String(url)).toMatch(new RegExp('/canvas-tasks/' + operationId + '$'));
    if (deliveries) return success({ dispatch });
    pendingReads++;
    return success({ pending: true });
  });
  const sending = sendCanvasTask(api, 'copy', task, 'auto').then(value => ({ value }), error => ({ error }));
  await vi.advanceTimersByTimeAsync(33_000);
  expect(await sending).toEqual({ value: accepted });
  expect(posts).toBe(1);
  expect(deliveries).toBe(1);
  expect(pendingReads).toBeGreaterThan(0);
  expect(network.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it.each([
  { phase: 'settled', status: 'accepted', retryable: false },
  { phase: 'settled', status: 'failed', code: 'delivery_failed', retryable: true },
] as const)('keeps a primary message receipt with status $status across a stale list read', async delivery => {
  const api = client();
  const threadId = 'root-' + delivery.status;
  const key = deliveryFailureKey('copy', threadId, 'message');
  const receipt = agentDeliveryReceiptSchema.parse({
    schemaVersion: 2, dispatchId: 'dsp_' + '0'.repeat(32), messageId: 'message', updatedAt: '2026-12-04T00:00:00.000Z',
    destination: keyOfTarget(destination), targetLabel: 'Fixture', attempt: 1, delivery,
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(success({ dispatch: receipt }));
  await dispatchSaved(api, 'copy', threadId, 'message', 2, { version: 2, destination: keyOfTarget(destination) });

  const stale = { ...receipt, delivery: { phase: 'sending' } } as const;
  watchCommentReceipt(key)(stale);
  expect(currentCommentReceipt(key)).toEqual(receipt);
  expect(currentCommentReceipt(key, stale)).toEqual(receipt);
  const retry = { ...stale, attempt: 2 };
  watchCommentReceipt(key)(retry);
  expect(currentCommentReceipt(key, stale)).toEqual(retry);
});

it('gives synced T3 chats distinct radio names and tooltips for each personal bridge', () => {
  const common: AgentTarget = { ...destination, targetRef: 't3code:thread:synced:review:thread', label: 'Synced review',
    transport: 'personal-bridge', environment: { label: 'Workstation', locality: 'remote' } };
  const targets = ['bridge-install-alpha', 'bridge-install-bravo'].map(instanceId => ({ ...common, instanceId }));
  const render = (ordered: AgentTarget[]) => {
    const delivery: AgentDelivery = {
      protocol: 2, data: { ...data(false), targets: ordered }, targets: ordered, connectedTargets: ordered,
      target: undefined, current: undefined, t3: undefined, hasT3: true, orcaDiscoveryIncomplete: false, available: true, checked: false,
      selecting: false, personal: true, local: false, sessionIde: 'auto', watchPicker: undefined, followCurrent: undefined, prepareSend: () => undefined, refresh: () => undefined,
      select: async () => {}, bind: async () => {}, setRequested: () => undefined,
    };
    return renderToStaticMarkup(createElement(ConnectionPicker, {
      delivery, empty: '',
    }));
  };
  for (const html of [render(targets), render([...targets].reverse())]) {
    for (const id of ['ll-alpha', 'll-bravo']) {
      const tooltip = 'Synced review · Fixture · Workstation · synced:review:thread · ' + id;
      expect(html).toContain('data-tooltip="T3 Code · ' + tooltip + '"');
      const radio = html.match(/<button[^>]+role="radio"[^>]*>[\s\S]*?<\/button>/g)?.find(button => button.includes(tooltip));
      expect(radio).toContain('class="connection-picker-name">T3 Code · Synced review</span>');
      expect(radio).toContain('class="connection-picker-installation"> · ' + id + '</span>');
      expect(radio).not.toContain('aria-label');
    }
    expect(html).not.toMatch(/\btitle=|<select[\s>]/);
  }
});

it('keeps local discovery polling at the normal cadence after the picker closes', async () => {
  vi.useFakeTimers();
  const api = client();
  api.useIdentity({ actor: 'human', mode: 'local', authMode: 'trusted_local', previewOrigin: 'http://localhost:4001', operations: [] });
  const store = deliveryStore(api, 'picker-poll-closure');
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => success(data(false)));
  const closeComposer = store.subscribe(() => {});
  let closePicker: (() => void) | undefined;
  try {
    await vi.advanceTimersByTimeAsync(0);
    closePicker = store.watchPicker();
    await vi.advanceTimersByTimeAsync(3_000);
    const cacheHeaders = () => network.mock.calls.map(([, init]) => new Headers(init?.headers).get('Cache-Control'));
    expect(cacheHeaders()).toEqual(['no-cache', 'no-cache', 'no-cache']);
    closePicker();
    closePicker = undefined;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cacheHeaders()).toEqual(['no-cache', 'no-cache', 'no-cache', 'no-cache']);
  } finally {
    closePicker?.();
    closeComposer();
    vi.useRealTimers();
  }
});
