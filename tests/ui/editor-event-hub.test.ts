import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { EditorEventHub, type OpenEditorStream } from '../../src/ui/editor-event-hub.js';
import { editorEventChannel } from '../../src/ui/editor-event-subscribe.js';

class TestChannel {
  static readonly channels = new Set<TestChannel>();
  onmessage?: (event: { data: unknown }) => void;

  constructor(readonly name: string) { TestChannel.channels.add(this); }

  postMessage(data: unknown) {
    for (const receiver of TestChannel.channels) {
      if (receiver !== this && receiver.name === this.name) {
        void Promise.resolve().then(() => receiver.onmessage?.({ data: structuredClone(data) }));
      }
    }
  }

  close() { TestChannel.channels.delete(this); this.onmessage = undefined; }
}

function lockQueue() {
  const pending = new Map<string, Promise<void>>();
  return {
    request(name: string, { signal }: { signal: AbortSignal }, run: () => Promise<void>) {
      const next = (pending.get(name) ?? Promise.resolve()).then(() => signal.aborted ? undefined : run());
      pending.set(name, next);
      return next;
    },
  };
}

function transport() {
  const streams = new Set<{ copies: readonly string[]; receive: (event: unknown) => void }>();
  const open = vi.fn<OpenEditorStream>((copies, receive, signal, opened) => new Promise(resolve => {
    const stream = { copies, receive };
    streams.add(stream);
    signal.addEventListener('abort', () => { streams.delete(stream); resolve(); }, { once: true });
    opened();
  }));
  return { streams, open };
}

const testOrigin = 'http://127.0.0.1:1234';
let documentState: EventTarget & { hidden: boolean };
beforeEach(() => {
  vi.useFakeTimers();
  documentState = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', documentState);
  vi.stubGlobal('location', new URL(testOrigin));
  vi.stubGlobal('navigator', { locks: lockQueue(), onLine: true });
  vi.stubGlobal('BroadcastChannel', TestChannel);
});
afterEach(() => {
  for (const channel of TestChannel.channels) channel.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => vi.advanceTimersByTimeAsync(200);

test('one lock owner merges copy scopes and relays events only to the matching subscriptions', async () => {
  const key = { name: 'channel', lock: 'lock' };
  const leader = transport();
  const follower = transport();
  const home = transport();
  const alpha = vi.fn(), beta = vi.fn(), account = vi.fn();
  const status = vi.fn();
  const stopLeader = new EditorEventHub(key, leader.open, () => {}).subscribe({ scope: 'wc-a', receive: alpha, status });
  const stopFollower = new EditorEventHub(key, follower.open, () => {}).subscribe({ scope: 'wc-b', receive: beta, status });
  const stopHome = new EditorEventHub(key, home.open, () => {}).subscribe({ scope: null, receive: account, status });
  try {
    await settle();
    expect(leader.open).toHaveBeenCalledTimes(1);
    expect(follower.open).not.toHaveBeenCalled();
    expect(home.open).not.toHaveBeenCalled();
    const [stream] = leader.streams;
    expect(stream?.copies).toEqual(['wc-a', 'wc-b']);
    const changed = { type: 'project-changed', workingCopyId: 'wc-b' };
    const bridge = { type: 'external-state', bridge: 'v1' };
    stream?.receive(changed);
    stream?.receive(bridge);
    await settle();
    expect(beta).toHaveBeenCalledExactlyOnceWith(changed);
    expect(account).toHaveBeenCalledExactlyOnceWith(bridge);
    expect(alpha).not.toHaveBeenCalled();

    stopLeader();
    await settle();
    expect(leader.streams.size).toBe(0);
    expect(home.open).not.toHaveBeenCalled();
    const [successor] = follower.streams;
    expect(successor?.copies).toEqual(['wc-b']);
    successor?.receive({ type: 'session-ended' });
    await settle();
    expect(account).toHaveBeenLastCalledWith({ type: 'session-ended' });
    expect(beta).toHaveBeenLastCalledWith({ type: 'session-ended' });
    expect(status).toHaveBeenLastCalledWith(true);
  } finally {
    stopFollower();
    stopHome();
    stopLeader();
  }
});

test('fallback pauses on hidden and pagehide and resumes on visibility and pageshow', async () => {
  const port = transport();
  const stop = new EditorEventHub(undefined, port.open, () => {})
    .subscribe({ scope: 'wc-a', receive: vi.fn(), status: vi.fn() });
  try {
    await settle();
    expect(port.streams.size).toBe(1);
    documentState.hidden = true;
    documentState.dispatchEvent(new Event('visibilitychange'));
    expect(port.streams.size).toBe(0);
    documentState.hidden = false;
    documentState.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(port.streams.size).toBe(1);
    window.dispatchEvent(new Event('pagehide'));
    expect(port.streams.size).toBe(0);
    window.dispatchEvent(new Event('pageshow'));
    await settle();
    expect(port.streams.size).toBe(1);
  } finally { stop(); }
});

test('external channel and lock scope follow the credential', async () => {
  const session = await editorEventChannel(testOrigin, 'external', 'test-credential-one');
  expect(session).toEqual(await editorEventChannel(testOrigin, 'external', 'test-credential-one'));
  const other = await editorEventChannel(testOrigin, 'external', 'test-credential-two');
  expect(session?.name).toBeDefined();
  expect(session?.name).not.toBe(session?.lock);
  expect(session?.name).not.toBe(other?.name);
  expect(session?.lock).not.toBe(other?.lock);
  vi.stubGlobal('navigator', { onLine: true });
  expect(await editorEventChannel(testOrigin, 'external', 'test-credential-one')).toBeUndefined();
});
