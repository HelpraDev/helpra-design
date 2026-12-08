import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { dispatchDestinationSchema, type AgentDispatch, type DispatchDestination } from '../contracts/agent-targets.js';
import { agentTargetKeySchema, sessionIdeSchema } from '../contracts/agent-providers.js';
import type { AgentDeliveryReceipt } from '../contracts/agent-delivery.js';
import { blocksReplyDelivery, confirmsReplyDelivery } from '../shared/agent-dispatch.js';

export const deliveryIntentSchema = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), destination: dispatchDestinationSchema }),
  z.strictObject({ version: z.literal(2), destination: agentTargetKeySchema, sessionIde: sessionIdeSchema.optional(), followCurrent: z.literal(true).optional() }),
]);
export type DeliveryIntent = z.infer<typeof deliveryIntentSchema>;

const failures = new Map<string, string>();
const activeRequests = new Map<string, { count: number }>();
type ReceiptRead = { released?: Set<string>; releaseFloor?: string };
const activeReceiptReads = new Map<string, Set<ReceiptRead>>();
export type CommentDispatch = AgentDispatch | AgentDeliveryReceipt;
type ReceiptEntry = { receipt: CommentDispatch; source: 'request' | 'status'; releaseFloor?: string };
export type CommentReceiptConflict = { dispatchId: string; baseline: CommentDispatch | undefined; releaseFloor: string };
export const maxRetainedSettledCommentReceipts = 512;
export const maxRetainedPendingCommentReceipts = 512;
const receipts = new Map<string, ReceiptEntry>();
const settledKeys = new Set<string>();
const pendingKeys = new Set<string>();
const observedThreads = new Map<string, number>();
const listeners = new Set<() => void>();
let revision = 0;
function notify() { revision++; for (const listener of listeners) listener(); }

export function awaitingReceipt(receipt: CommentDispatch): boolean {
  return 'delivery' in receipt ? receipt.delivery.phase !== 'settled' : receipt.status === 'queued';
}

function isNewerReceipt(receipt: CommentDispatch, other: CommentDispatch): boolean {
  if (receipt.dispatchId === other.dispatchId && 'attempt' in receipt && 'attempt' in other && receipt.attempt !== other.attempt)
    return receipt.attempt > other.attempt;
  return receipt.updatedAt > other.updatedAt ||
    receipt.updatedAt === other.updatedAt && !awaitingReceipt(receipt) && awaitingReceipt(other);
}

export function rememberCommentDelivery(key: string, receipt: CommentDispatch) {
  const previous = receipts.get(key)?.receipt;
  if (previous && !isNewerReceipt(receipt, previous)) return;
  storeReceipt(key, { receipt, source: 'request' });
}

function storeReceipt(key: string, entry: ReceiptEntry): void {
  receipts.set(key, entry);
  settledKeys.delete(key);
  pendingKeys.delete(key);
  if (awaitingReceipt(entry.receipt)) {
    pendingKeys.add(key);
    prunePendingReceipts();
  } else {
    settledKeys.add(key);
    if (settledKeys.size > maxRetainedSettledCommentReceipts) {
      const oldest = settledKeys.values().next().value;
      if (oldest !== undefined) forgetReceipt(oldest);
    }
  }
  notify();
}

function prunePendingReceipts(): void {
  if (pendingKeys.size <= maxRetainedPendingCommentReceipts) return;
  const observedPrefixes = [...observedThreads.keys()];
  const evictable = [...pendingKeys].filter(key => !activeRequests.has(key) && !observedPrefixes.some(prefix => key.startsWith(prefix)));
  const overflow = evictable.length - maxRetainedPendingCommentReceipts;
  if (overflow <= 0) return;
  for (const key of evictable.slice(0, overflow)) forgetReceipt(key);
}

function forgetReceipt(key: string): void {
  receipts.delete(key);
  settledKeys.delete(key);
  pendingKeys.delete(key);
}

export function currentCommentReceipt(key: string, fromServer?: CommentDispatch): CommentDispatch | undefined {
  return latestCommentReceipt(receipts.get(key)?.receipt, fromServer);
}

function latestCommentReceipt(previous?: CommentDispatch, incoming?: CommentDispatch): CommentDispatch | undefined {
  return previous && (!incoming || isNewerReceipt(previous, incoming)) ? previous : incoming;
}

function latestReceiptTime(first = '', second = ''): string {
  return first > second ? first : second;
}

// A successful status read may replace a released batch reservation with an older direct receipt.
export function reconcileCommentReceipt(previous: CommentDispatch, incoming?: CommentDispatch): CommentDispatch | undefined {
  if (awaitingReceipt(previous) && previous.dispatchId !== incoming?.dispatchId) return incoming;
  return latestCommentReceipt(previous, incoming);
}

export function watchCommentReceipt(key: string, cacheResult = false, confirmationFloor?: string) {
  const before = receipts.get(key);
  const group = activeReceiptReads.get(key) ?? new Set<ReceiptRead>();
  const read: ReceiptRead = {};
  group.add(read);
  activeReceiptReads.set(key, group);

  function close() {
    if (activeReceiptReads.get(key) !== group || !group.delete(read)) return false;
    if (!group.size) activeReceiptReads.delete(key);
    return true;
  }

  function apply(receipt?: CommentDispatch): CommentReceiptConflict | undefined {
    if (!close() || (receipt && read.released?.has(receipt.dispatchId))) return;
    const current = receipts.get(key);
    const concurrent = current !== before;
    const previous = current?.receipt;
    const sameDispatch = receipt?.dispatchId === previous?.dispatchId;
    const floor = latestReceiptTime(confirmationFloor, latestReceiptTime(read.releaseFloor, current?.releaseFloor));
    const continuingReservation = previous && sameDispatch && awaitingReceipt(previous);
    if (floor && receipt && awaitingReceipt(receipt) && !continuingReservation && receipt.updatedAt <= floor) {
      if (receipt.updatedAt < floor) return;
      if (concurrent || read.releaseFloor) return { dispatchId: receipt.dispatchId, baseline: previous, releaseFloor: floor };
    }
    if (!current) {
      if (cacheResult && receipt && !activeRequests.has(key)) {
        if (!before) storeReceipt(key, { receipt, source: 'status' });
        else if (read.releaseFloor !== undefined) {
          if (receipt.updatedAt > latestReceiptTime(before.receipt.updatedAt, read.releaseFloor)) {
            storeReceipt(key, { receipt, source: 'status' });
          } else return { dispatchId: receipt.dispatchId, baseline: previous, releaseFloor: floor };
        }
      }
      return;
    }
    const saved = current.receipt;
    if (concurrent || activeRequests.has(key)) {
      if (receipt && sameDispatch && isNewerReceipt(receipt, saved)) storeReceipt(key, { ...current, receipt });
      if (receipt && !sameDispatch && !activeRequests.has(key) &&
        (awaitingReceipt(receipt) || confirmsReplyDelivery(receipt))) {
        if (receipt.updatedAt > saved.updatedAt && !(awaitingReceipt(receipt) && confirmsReplyDelivery(saved))) {
          storeReceipt(key, { receipt, source: 'status' });
        } else return { dispatchId: receipt.dispatchId, baseline: saved, releaseFloor: floor };
      }
      return;
    }
    // A POST receipt can precede the corresponding GET projection.
    if (!receipt && current.source === 'request') return;
    const reservationAfterFailure = receipt && !sameDispatch && current.source === 'status' &&
      !blocksReplyDelivery(saved) && blocksReplyDelivery(receipt);
    const fresh = reservationAfterFailure ? receipt : reconcileCommentReceipt(saved, receipt);
    if (fresh === saved || (fresh && sameDispatch && !isNewerReceipt(fresh, saved))) return;
    let releaseFloor = current.releaseFloor;
    if (awaitingReceipt(saved) && (!fresh || (!sameDispatch && !blocksReplyDelivery(fresh)))) {
      releaseFloor = latestReceiptTime(releaseFloor, saved.updatedAt);
      // Fence the released dispatch on overlapping reads while allowing a different attempt.
      for (const overlapping of group) {
        overlapping.released ??= new Set();
        overlapping.released.add(saved.dispatchId);
        overlapping.releaseFloor = latestReceiptTime(overlapping.releaseFloor, releaseFloor);
      }
    }
    if (fresh) storeReceipt(key, { receipt: fresh, source: sameDispatch ? current.source : 'status', releaseFloor });
    else {
      forgetReceipt(key);
      notify();
    }
  }
  return Object.assign(apply, { close });
}

export function replyDeliveryBlocked(key: string): boolean {
  const receipt = receipts.get(key)?.receipt;
  return activeRequests.has(key) || Boolean(receipt && blocksReplyDelivery(receipt));
}

export function replyDeliveryConfirmed(key: string): boolean {
  const receipt = receipts.get(key)?.receipt;
  return Boolean(receipt && confirmsReplyDelivery(receipt));
}

export function replyAwaitingReceipt(key: string): boolean {
  const receipt = receipts.get(key)?.receipt;
  return Boolean(receipt && awaitingReceipt(receipt));
}

export function useCommentDeliveryRevision(): number {
  return useSyncExternalStore(subscribeCommentDelivery, () => revision, () => 0);
}

type CommentReceiptSnapshot = ReadonlyMap<string, CommentDispatch>;
export const emptyCommentReceipts: CommentReceiptSnapshot = new Map();

export function createCommentReceiptSnapshot(keys: ReadonlyArray<{ key: string }>): () => CommentReceiptSnapshot {
  let snapshot = emptyCommentReceipts;
  return () => {
    if (keys.some(({ key }) => snapshot.get(key) !== currentCommentReceipt(key))) {
      snapshot = new Map(keys.flatMap(({ key }) => {
        const receipt = currentCommentReceipt(key);
        return receipt ? [[key, receipt] as const] : [];
      }));
    }
    return snapshot;
  };
}

export function hasNewPendingCommentReceipt(previous: CommentReceiptSnapshot, current: CommentReceiptSnapshot): boolean {
  if (previous === current) return false;
  // Reconciliation keeps the same receipt object until it accepts an updated value.
  for (const [key, receipt] of current) {
    if (previous.get(key) !== receipt && awaitingReceipt(receipt)) return true;
  }
  return false;
}

export function subscribePendingCommentReceipts(read: () => CommentReceiptSnapshot, onProgress: () => void): () => void {
  let previous = read();
  return subscribeCommentDelivery(() => {
    const current = read();
    const progressed = hasNewPendingCommentReceipt(previous, current);
    previous = current;
    if (progressed) onProgress();
  });
}

function threadDeliveryPrefix(workingCopyId: string, threadId: string, ownerId?: string): string {
  const scope = ownerId ? [ownerId, workingCopyId, threadId] : [workingCopyId, threadId];
  return 'helpra-design:comment-delivery:' + JSON.stringify(scope).slice(0, -1) + ',';
}

export function retainThreadPendingReceipts(workingCopyId: string, threadId: string, ownerId?: string): () => void {
  const prefix = threadDeliveryPrefix(workingCopyId, threadId, ownerId);
  observedThreads.set(prefix, (observedThreads.get(prefix) ?? 0) + 1);
  return () => {
    const count = observedThreads.get(prefix) ?? 0;
    if (count > 1) observedThreads.set(prefix, count - 1);
    else observedThreads.delete(prefix);
    const before = pendingKeys.size;
    prunePendingReceipts();
    if (pendingKeys.size !== before) notify();
  };
}

export function deliveryFailureKey(workingCopyId: string, threadId: string, messageId: string, ownerId?: string): string {
  return threadDeliveryPrefix(workingCopyId, threadId, ownerId) + JSON.stringify(messageId) + ']';
}

export function forgetThreadDelivery(workingCopyId: string, threadId: string, ownerId?: string): void {
  const prefix = threadDeliveryPrefix(workingCopyId, threadId, ownerId);
  for (const key of receipts.keys()) if (key.startsWith(prefix)) forgetReceipt(key);
  for (const key of failures.keys()) if (key.startsWith(prefix)) failures.delete(key);
  for (const key of activeRequests.keys()) if (key.startsWith(prefix)) activeRequests.delete(key);
  for (const key of activeReceiptReads.keys()) if (key.startsWith(prefix)) activeReceiptReads.delete(key);
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch { /* The in-memory state has already been cleared. */ }
  notify();
}

function savedFailure(key: string): string | null {
  try { return failures.get(key) ?? sessionStorage.getItem(key); }
  catch { return failures.get(key) ?? null; }
}

export function setDeliveryFailure(key: string, intent?: DeliveryIntent): void {
  if (intent) {
    const value = JSON.stringify(intent);
    failures.set(key, value);
    try { sessionStorage.setItem(key, value); } catch { /* Keep the current tab's in-memory record. */ }
  } else {
    failures.delete(key);
    try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
  }
  notify();
}

export function startDeliveryRequest(key: string) {
  const group = activeRequests.get(key) ?? { count: 0 };
  group.count++;
  activeRequests.set(key, group);
  notify();
  const isActive = () => activeRequests.get(key) === group;
  return {
    isActive,
    finish() {
      if (!isActive()) return;
      if (--group.count === 0) {
        activeRequests.delete(key);
        prunePendingReceipts();
      }
      notify();
    },
  };
}

export function subscribeCommentDelivery(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDeliveryInProgress(key?: string): boolean {
  return useSyncExternalStore(subscribeCommentDelivery, () => key !== undefined && isDeliveryInProgress(key), () => false);
}

export const isDeliveryInProgress = (key: string) => activeRequests.has(key);

export function useDeliveryFailure(key: string): DeliveryIntent | undefined {
  const value = useSyncExternalStore(subscribeCommentDelivery, () => savedFailure(key));
  return parseDeliveryFailure(value);
}

export function currentDeliveryFailure(key: string): DeliveryIntent | undefined {
  return parseDeliveryFailure(savedFailure(key));
}

function parseDeliveryFailure(value: string | null): DeliveryIntent | undefined {
  if (!value) return undefined;
  try {
    const raw: unknown = JSON.parse(value);
    const intent = deliveryIntentSchema.safeParse(raw);
    if (intent.success) return intent.data;
    const destination: DispatchDestination | undefined = dispatchDestinationSchema.safeParse(raw).data;
    return destination ? { version: 1, destination } : undefined;
  } catch { return undefined; }
}
