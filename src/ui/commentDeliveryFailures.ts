import { useSyncExternalStore } from 'react';
import { dispatchDestinationSchema, type DispatchDestination } from '../contracts/agent-targets.js';

const failures = new Map<string, string>();
const listeners = new Set<() => void>();

export function deliveryFailureKey(workingCopyId: string, threadId: string, messageId: string) {
  return 'helpra-design:comment-delivery:' + JSON.stringify([workingCopyId, threadId, messageId]);
}

function savedFailure(key: string): string | null {
  try { return failures.get(key) ?? sessionStorage.getItem(key); }
  catch { return failures.get(key) ?? null; }
}

export function setDeliveryFailure(key: string, destination?: DispatchDestination): void {
  if (destination) {
    const value = JSON.stringify(destination);
    failures.set(key, value);
    try { sessionStorage.setItem(key, value); } catch { /* Keep the current tab's in-memory record. */ }
  } else {
    failures.delete(key);
    try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDeliveryFailure(key: string): DispatchDestination | undefined {
  const value = useSyncExternalStore(subscribe, () => savedFailure(key));
  if (!value) return undefined;
  try {
    const result = dispatchDestinationSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : undefined;
  } catch { return undefined; }
}
