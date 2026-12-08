import { EditorEventHub, type EventChannel, type EditorEventSubscription, type OpenEditorStream } from './editor-event-hub.js';

const hubs = new Map<string, EditorEventHub>();

export function subscribeEditorEvents(key: Promise<EventChannel | undefined>, fallbackKey: string,
  open: OpenEditorStream, subscription: EditorEventSubscription): () => void {
  let stopped = false;
  let dispose: (() => void) | undefined;
  void key.catch(() => undefined).then(shared => {
    if (stopped) return;
    const group = shared?.name ?? fallbackKey;
    let hub = hubs.get(group);
    if (!hub) {
      hub = new EditorEventHub(shared, open, () => hubs.delete(group));
      hubs.set(group, hub);
    }
    dispose = hub.subscribe(subscription);
  });
  return () => { stopped = true; dispose?.(); };
}

export async function editorEventChannel(origin: string, kind: string, credential: string): Promise<EventChannel | undefined> {
  if (origin !== location.origin || !navigator.locks || typeof BroadcastChannel === 'undefined') return;
  const prefix = 'helpra-design:events:v1:' + kind;
  if (!credential) return { name: prefix, lock: prefix };
  if (!globalThis.crypto?.subtle) return;
  const digest = async (value: string) => {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  };
  const name = prefix + ':' + await digest(credential);
  // Lock names are enumerable. A lock name must not reveal the credential's channel.
  return { name, lock: prefix + ':' + await digest(name) };
}
