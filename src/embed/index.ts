import type { HelpraDesignHostBridge, HelpraDesignHostContext } from './types.js';
export type * from './types.js';

const protocol = 'helpra-design-host/v1';
const hostMethods = [
  'getContext', 'sendToAgent', 'titleChanged', 'selectionChanged',
  'openExternal', 'contextMenu', 'revealInFolder', 'setFullscreen',
] as const;
type Method = typeof hostMethods[number];

function packet(data: unknown): Record<string, unknown> | undefined {
  if (data && typeof data === 'object' && 'protocol' in data && data.protocol === protocol) {
    return data as Record<string, unknown>;
  }
  return undefined;
}

function exactOrigin(origin: string): string {
  if (!/^https?:\/\//.test(origin) || new URL(origin).origin !== origin) throw new Error('Expected an exact host origin');
  return origin;
}

/** The child must receive the trusted parent origin from its launcher. */
export function connectDesignHost(options?: { parentOrigin: string; child?: Window }): HelpraDesignHostBridge | undefined {
  const child = options?.child ?? window;
  const preload = child.helpraDesignHost;
  if (typeof preload?.getContext === 'function' && typeof preload.onContextChanged === 'function'
    && typeof preload.sendToAgent === 'function') return preload;
  if (!options || child.parent === child) return undefined;
  const origin = exactOrigin(options.parentOrigin);
  const parent = child.parent;
  function call<T>(method: Method, value?: unknown): Promise<T> {
    const id = Array.from(child.crypto.getRandomValues(new Uint32Array(4)), word => word.toString(16).padStart(8, '0')).join('');
    return new Promise((resolve, reject) => {
      function finish() {
        clearTimeout(timer);
        child.removeEventListener('message', receive);
      }
      function receive(event: MessageEvent) {
        if (event.origin !== origin || event.source !== parent) return;
        const message = packet(event.data);
        if (message?.type !== 'result' || message.id !== id) return;
        finish();
        if (message.ok === true) resolve(message.value as T);
        else reject(new Error('Design host command failed'));
      }
      const timer = setTimeout(() => { finish(); reject(new Error('Design host did not respond')); }, 10_000);
      child.addEventListener('message', receive);
      parent.postMessage({ protocol, type: 'call', id, method, value }, origin);
    });
  }
  return {
    getContext: () => call('getContext'),
    sendToAgent: payload => call('sendToAgent', payload),
    onContextChanged(listener) {
      const receive = (event: MessageEvent) => {
        if (event.origin !== origin || event.source !== parent) return;
        const message = packet(event.data);
        if (message?.type === 'context' && message.value && typeof message.value === 'object') {
          listener(message.value as Partial<HelpraDesignHostContext>);
        }
      };
      child.addEventListener('message', receive);
      return () => child.removeEventListener('message', receive);
    },
    titleChanged: state => { void call('titleChanged', state).catch(() => undefined); },
    selectionChanged: state => { void call('selectionChanged', state).catch(() => undefined); },
    openExternal: url => call('openExternal', url),
    contextMenu: event => { void call('contextMenu', event).catch(() => undefined); },
    revealInFolder: filename => call('revealInFolder', filename),
    setFullscreen: enabled => call('setFullscreen', enabled),
  };
}

/** Bind to one known iframe/window and origin. Remove the binding when the tab closes. */
export function exposeDesignHost(bridge: HelpraDesignHostBridge, child: Window, childOrigin: string, host: Window = window): () => void {
  const origin = exactOrigin(childOrigin);
  const receive = (event: MessageEvent) => {
    if (event.origin !== origin || event.source !== child) return;
    const message = packet(event.data);
    if (message?.type !== 'call' || typeof message.id !== 'string') return;
    const method = hostMethods.find(name => name === message.method);
    if (!method) return;
    const id = message.id;
    const handler = bridge[method] as ((value: unknown) => unknown) | undefined;
    void Promise.resolve().then(() => handler?.call(bridge, message.value)).then(
      value => child.postMessage({ protocol, type: 'result', id, ok: true, value }, origin),
      () => child.postMessage({ protocol, type: 'result', id, ok: false }, origin),
    );
  };
  host.addEventListener('message', receive);
  const unsubscribe = bridge.onContextChanged(value => child.postMessage({ protocol, type: 'context', value }, origin));
  return () => { host.removeEventListener('message', receive); unsubscribe(); };
}
