import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishDocumentReadiness, trackPreviewStatus } from '../../src/render/runtime-readiness.js';

function pendingImage(loading: 'lazy' | 'eager', top = 0) {
  let resolve = () => {};
  let reject = () => {};
  const promise = new Promise<void>((finish, fail) => { resolve = finish; reject = fail; });
  return { loading, decode: () => promise, resolve, reject,
    getBoundingClientRect: () => ({ left: 0, right: 32, top, bottom: top + 32 }) };
}

function mount(images: ReturnType<typeof pendingImage>[], fontsReady = Promise.resolve()) {
  vi.stubGlobal('document', { fonts: Object.assign([], { ready: fontsReady }), images });
  const send = vi.fn();
  const done = publishDocumentReadiness('default', () => true, send);
  return { send, done };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout, __HELPRA_SCENARIO_READY__: true });
  vi.stubGlobal('innerWidth', 800);
  vi.stubGlobal('innerHeight', 600);
  vi.stubGlobal('scrollX', 0);
  vi.stubGlobal('scrollY', 0);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(callback, 16));
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe.each(['before load', 'during load'])('SDK installed %s', timing => {
  it.each([false, true])('keeps an async load rejection fatal after loadEventEnd (resolved await: %s)', async afterAwait => {
    const events = new EventTarget();
    const doc = { readyState: 'loading' };
    const navigation = { loadEventEnd: 0 };
    vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
    vi.stubGlobal('document', doc);
    vi.stubGlobal('performance', { getEntriesByType: () => [navigation] });
    const send = vi.fn();
    const install = () => {
      const status = trackPreviewStatus(send);
      status.prepare();
      status.query('frame', false);
    };
    if (timing === 'during load') events.addEventListener('load', install);
    else install();

    async function onLoad() {
      if (afterAwait) await Promise.resolve();
      throw new Error('Test initialization error');
    }
    const queued = new Promise<void>(resolve => {
      events.addEventListener('load', () => {
        const promise = onLoad();
        void promise.catch(reason => {
          // Chromium queues the rejection report after the handler's microtasks finish.
          const event = Object.assign(new Event('unhandledrejection'), { promise, reason });
          setTimeout(() => events.dispatchEvent(event), 0);
          resolve();
        });
      });
    });
    doc.readyState = 'complete';
    events.dispatchEvent(new Event('load'));
    navigation.loadEventEnd = 1;
    await queued;
    events.dispatchEvent(new Event('pageshow'));
    await vi.runAllTimersAsync();
    expect(send).toHaveBeenCalledWith('preview-status', {
      requestId: 'frame', error: 'Unhandled promise rejection in preview.',
    });
  });
});

it('keeps later errors diagnostic when the SDK starts after pageshow', async () => {
  const events = new EventTarget();
  vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
  vi.stubGlobal('document', { readyState: 'complete' });
  const send = vi.fn();
  const status = trackPreviewStatus(send);
  status.prepare();
  status.query('frame', false);
  await vi.runAllTimersAsync();

  send.mockClear();
  events.dispatchEvent(Object.assign(new Event('unhandledrejection'), { promise: Promise.resolve() }));
  expect(send.mock.calls).toEqual([['diagnostic', expect.objectContaining({ code: 'preview_unhandled_rejection' })]]);
});

it('reports a live transport while explicit preparation is pending after load', () => {
  const events = new EventTarget();
  vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
  vi.stubGlobal('document', { readyState: 'complete' });
  const send = vi.fn();
  const status = trackPreviewStatus(send, true);
  status.query('before', false);
  status.prepare();
  status.query('after', false);
  expect(send.mock.calls).toEqual([
    ['preview-loading', { requestId: 'before' }],
    ['preview-status', { requestId: 'after', error: null }],
  ]);
});

it('presents without waiting for an offscreen lazy image but keeps full readiness pending', async () => {
  const image = pendingImage('lazy', 100_000);
  const { send, done } = mount([image]);
  await vi.advanceTimersByTimeAsync(50);
  expect(send).toHaveBeenCalledWith('document-prepared', null);
  expect(send).not.toHaveBeenCalledWith('ready', expect.anything());
  image.resolve();
  await vi.runAllTimersAsync();
  await done;
  expect(send).toHaveBeenCalledWith('ready', expect.objectContaining({ complete: true }));
});

it.each(['lazy', 'eager'] as const)('decodes a visible %s image before presenting', async loading => {
  const image = pendingImage(loading);
  const { send, done } = mount([image]);
  await vi.advanceTimersByTimeAsync(250);
  expect(send).not.toHaveBeenCalled();
  image.resolve();
  await vi.runAllTimersAsync();
  await done;
  expect(send.mock.calls.map(([type]) => type)).toEqual(['document-prepared', 'ready']);
});

it('bounds live presentation even when an eager image never settles', async () => {
  const image = pendingImage('eager');
  const { send, done } = mount([image]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(send).toHaveBeenCalledWith('document-prepared', null);
  expect(send).not.toHaveBeenCalledWith('ready', expect.anything());
  image.resolve();
  await vi.runAllTimersAsync();
  await done;
  expect(send).toHaveBeenCalledWith('ready', expect.objectContaining({ complete: true }));
});

it('checks the scenario after a late eager image finishes without delaying presentation', async () => {
  const image = pendingImage('eager');
  const state = Object.assign(window, { __HELPRA_SCENARIO_READY__: false });
  const { send, done } = mount([image]);
  window.setTimeout(() => {
    state.__HELPRA_SCENARIO_READY__ = true;
    image.resolve();
  }, 1250);

  await vi.advanceTimersByTimeAsync(1000);
  expect(send.mock.calls).toEqual([['document-prepared', null]]);
  await vi.advanceTimersByTimeAsync(250);
  await done;
  expect(send.mock.calls).toEqual([
    ['document-prepared', null],
    ['ready', expect.objectContaining({ complete: true })],
  ]);
});

it.each([false, true])('observes an early scenario rejection and checks the latest signal (replaced: %s)', async replaced => {
  const image = pendingImage('eager');
  let rejectScenario = () => {};
  const scenario = new Promise<void>((_, reject) => { rejectScenario = reject; });
  const state = Object.assign(window, { __HELPRA_SCENARIO_READY__: scenario as Promise<void> | boolean });
  const { send, done } = mount([image]);
  await vi.advanceTimersByTimeAsync(1800);
  rejectScenario();
  await vi.advanceTimersByTimeAsync(100);
  expect(send.mock.calls).toEqual([['document-prepared', null]]);

  if (replaced) state.__HELPRA_SCENARIO_READY__ = true;
  image.resolve();
  await done;
  expect(send).toHaveBeenCalledWith('ready', expect.objectContaining({ complete: replaced }));
  const warnings = send.mock.calls.filter(([type]) => type === 'diagnostic');
  expect(warnings).toEqual(replaced ? [] : [['diagnostic', expect.objectContaining({
    code: 'preview_readiness_incomplete', severity: 'warning',
  })]]);
});

it('presents while the full-readiness scenario promise is still pending', async () => {
  let finishScenario = () => {};
  const scenario = new Promise<void>(resolve => { finishScenario = resolve; });
  Object.assign(window, { __HELPRA_SCENARIO_READY__: scenario });
  const { send, done } = mount([]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(send.mock.calls).toEqual([['document-prepared', null]]);

  finishScenario();
  await done;
  expect(send).toHaveBeenCalledWith('ready', expect.objectContaining({ complete: true }));
});

it('reports an asset failure after reveal without certifying a complete document', async () => {
  const image = pendingImage('eager');
  const { send, done } = mount([image]);
  await vi.advanceTimersByTimeAsync(2000);
  image.reject();
  await vi.runAllTimersAsync();
  await done;
  expect(send.mock.calls.map(([type]) => type)).toEqual(['document-prepared', 'diagnostic', 'ready']);
  expect(send).toHaveBeenCalledWith('ready', expect.objectContaining({ complete: false }));
});

it('includes images mounted while fonts are loading in both readiness checks', async () => {
  let finishFonts = () => {};
  const fonts = new Promise<void>(resolve => { finishFonts = resolve; });
  const images: ReturnType<typeof pendingImage>[] = [];
  const { done, send } = mount(images, fonts);
  const image = pendingImage('eager');
  images.push(image);
  finishFonts();
  await vi.advanceTimersByTimeAsync(100);
  expect(send).not.toHaveBeenCalled();
  image.resolve();
  await vi.runAllTimersAsync();
  await done;
  expect(send).toHaveBeenCalledWith('ready', expect.objectContaining({ complete: true }));
});
