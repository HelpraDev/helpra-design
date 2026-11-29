import { expect, test, vi } from 'vitest';
import { connectDesignHost, exposeDesignHost, type HelpraDesignHostBridge, type HelpraDesignHostContext } from '../../src/embed/index.js';

const parentOrigin = 'https://host.example.org', childOrigin = 'https://design.example.org';
const context: HelpraDesignHostContext = {
  host: 'orca', authMode: 'trusted-local', theme: 'dark', locale: 'en', activeAgent: null, availableAgents: [],
  capabilities: { sendToAgent: true, nativeContextMenu: true, fullscreenToggle: true, revealInFolder: false },
};

function wire() {
  const parentBus = new EventTarget(), childBus = new EventTarget();
  const parent = parentBus as unknown as Window, child = childBus as unknown as Window;
  function fire(bus: EventTarget, data: unknown, source: Window, origin: string) {
    bus.dispatchEvent(Object.assign(new Event('message'), { origin, source, data }));
  }
  Object.assign(child, {
    parent,
    postMessage(data: unknown, origin: string) { if (origin === childOrigin) fire(childBus, data, parent, parentOrigin); },
  });
  Object.assign(parent, {
    postMessage(data: unknown, origin: string) { if (origin === parentOrigin) fire(parentBus, data, child, childOrigin); },
  });
  return { parent, child, fire };
}

test('preload is used with an isolated child window', async () => {
  const { child } = wire();
  const bridge: HelpraDesignHostBridge = {
    async getContext() { return context; },
    onContextChanged() { return () => {}; },
    async sendToAgent() { return { delivered: true }; },
  };
  child.helpraDesignHost = bridge;
  expect(connectDesignHost({ parentOrigin, child })).toBe(bridge);
});

test('postMessage SDK verifies both origins and relays lifecycle and commands', async () => {
  const { parent, child, fire } = wire();
  let update: (patch: Partial<HelpraDesignHostContext>) => void = () => {};
  const unsubscribe = vi.fn();
  const setFullscreen = vi.fn<NonNullable<HelpraDesignHostBridge['setFullscreen']>>().mockResolvedValue(undefined);
  const expose = exposeDesignHost({
    async getContext() { return context; },
    async sendToAgent() { return { delivered: true, messageId: 'mock' }; },
    onContextChanged(listener) { update = listener; return unsubscribe; },
    setFullscreen,
  }, child, childOrigin, parent);
  const bridge = connectDesignHost({ parentOrigin, child });
  const changes = vi.fn();
  const stop = bridge?.onContextChanged(changes);
  expect(await bridge?.getContext()).toEqual(context);
  fire(parent, { protocol: 'helpra-design-host/v1', type: 'call', id: 'untrusted', method: 'setFullscreen', value: false }, child, 'https://other.example.org');
  fire(child, { protocol: 'helpra-design-host/v1', type: 'context', value: { locale: 'ru' } }, child, parentOrigin);
  await bridge?.setFullscreen?.(true);
  expect(setFullscreen.mock.calls).toEqual([[true]]);
  update({ theme: 'light' });
  stop?.();
  update({ theme: 'dark' });
  expect(changes.mock.calls).toEqual([[{ theme: 'light' }]]);
  expose();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
