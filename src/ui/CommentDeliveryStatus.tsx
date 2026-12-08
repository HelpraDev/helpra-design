import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Thread } from '../contracts/review.js';
import { dispatchSaved, readCommentDeliveryStatuses, refreshRejectedAgentTarget } from './agentDelivery.js';
import { agentDeliveryCopy, deliveryErrorLabel, providerLabel } from './agentDeliveryCopy.js';
import { awaitingReceipt, createCommentReceiptSnapshot, deliveryFailureKey, emptyCommentReceipts, hasNewPendingCommentReceipt,
  isDeliveryInProgress, reconcileCommentReceipt, retainThreadPendingReceipts, subscribeCommentDelivery, subscribePendingCommentReceipts,
  useDeliveryFailure, useDeliveryInProgress, watchCommentReceipt, type CommentDispatch, type CommentReceiptConflict } from './commentDeliveryFailures.js';
import type { DesignClient } from './api.js';
import { Button, Notice } from './primitives.js';
import { publicSandbox } from './publicSandbox.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

type Status = { messageId: string; dispatch: CommentDispatch };
const poolReceiptRetryDelays = [150, 450, 1000] as const;
const statusReadRetryDelays = [250, 1000, 3200] as const;
const pendingReceiptDelays = [80, 200, 500, 1000] as const;

export function createCommentStatusRetry() {
  let readRetry = 0;
  let poolRetry = 0;
  let pendingRetry = 0;
  let stopped: 'idle' | 'failed' | undefined;
  let confirmingConflicts: ReadonlyMap<string, CommentReceiptConflict> = new Map();
  return {
    delay({ failed, missingPoolReceipt, pending, pendingAdvanced = false }: {
      failed: boolean; missingPoolReceipt: boolean; pending: boolean; pendingAdvanced?: boolean;
    }) {
      if (failed) {
        const delay = statusReadRetryDelays[readRetry++];
        if (delay === undefined && pendingAdvanced) {
          readRetry = 0;
          stopped = undefined;
          return 0;
        }
        stopped = delay === undefined ? 'failed' : undefined;
        return delay;
      }
      readRetry = 0;
      const poolDelay = missingPoolReceipt ? poolReceiptRetryDelays[poolRetry++] : undefined;
      if (!pending) pendingRetry = 0;
      const delay = poolDelay ?? (pending ? pendingReceiptDelays[pendingRetry++] ?? 2000 : undefined);
      stopped = delay === undefined ? 'idle' : undefined;
      return delay;
    },
    resume(trigger: 'connection' | 'pending-receipt' = 'connection') {
      if (!stopped || (stopped === 'idle' && trigger === 'connection')) return false;
      stopped = undefined;
      readRetry = 0;
      return true;
    },
    confirmNewConflicts(conflicts: ReadonlyMap<string, CommentReceiptConflict>) {
      const shouldRead = [...conflicts].some(([messageId, conflict]) => {
        const previous = confirmingConflicts.get(messageId);
        return !previous || previous.dispatchId !== conflict.dispatchId ||
          previous.baseline !== conflict.baseline || previous.releaseFloor !== conflict.releaseFloor;
      });
      confirmingConflicts = conflicts;
      return shouldRead;
    },
    confirmationFloor(messageId: string) {
      return confirmingConflicts.get(messageId)?.releaseFloor;
    },
  };
}

function mergeDeliveryStatuses(previous: readonly Status[], incoming: readonly Status[]): Status[] {
  const messages = new Map(incoming.map(({ messageId, dispatch }) => [messageId, dispatch]));
  for (const { messageId, dispatch } of previous) {
    const fresh = messages.get(messageId);
    const latest = reconcileCommentReceipt(dispatch, fresh);
    if (latest) messages.set(messageId, latest);
  }
  return [...messages].map(([messageId, dispatch]) => ({ messageId, dispatch }));
}

export function displayedCommentReceipt(current?: CommentDispatch, lastRead?: CommentDispatch): CommentDispatch | undefined {
  // Only settled receipts can outlive eviction from the shared cache.
  return current ?? (lastRead && !awaitingReceipt(lastRead) ? lastRead : undefined);
}

export function isSentComment(dispatch: CommentDispatch): boolean {
  return 'delivery' in dispatch
    ? dispatch.delivery.phase === 'settled' && dispatch.delivery.status === 'accepted'
    : dispatch.status === 'delivered';
}

export function useCommentDeliveryStatuses(client: DesignClient, workingCopyId: string, threadId?: string, {
  messageId, messages, poolSentIds,
}: { messageId?: string; messages?: Thread['messages']; poolSentIds?: readonly string[] } = {}) {
  const [result, setResult] = useState<{ scope: string; items: Status[] }>();
  const [refresh, setRefresh] = useState(0);
  const ownerId = client.personalOwnerId;
  // Refreshes can replace message objects without changing the receipts this effect reads.
  const messageIds = messages ? messages.filter(message => message.author === 'human').map(message => message.id).join(' ')
    : messageId ?? '';
  const keys = useMemo(() => {
    if (!threadId || !messageIds) return [];
    return messageIds.split(' ').map(id => ({ id, key: deliveryFailureKey(workingCopyId, threadId, id, ownerId) }));
  }, [workingCopyId, threadId, ownerId, messageIds]);
  const readReceipts = useMemo(() => createCommentReceiptSnapshot(keys), [keys]);
  const receipts = useSyncExternalStore(subscribeCommentDelivery, readReceipts, () => emptyCommentReceipts);
  const activeDispatches = useSyncExternalStore(subscribeCommentDelivery,
    () => JSON.stringify(keys.filter(({ key }) => isDeliveryInProgress(key)).map(({ key }) => key)), () => '[]');
  const scope = JSON.stringify([ownerId, workingCopyId, threadId]);
  const poolMessages = poolSentIds?.join(' ') ?? '';
  const openDiscussion = messages !== undefined;
  useEffect(() => {
    if (!publicSandbox && openDiscussion && threadId) return retainThreadPendingReceipts(workingCopyId, threadId, ownerId);
  }, [openDiscussion, ownerId, threadId, workingCopyId]);
  useEffect(() => {
    // The approval discussion can appear before its dispatch is recorded.
    if (publicSandbox || !threadId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const retry = createCommentStatusRetry();
    const missingPoolReceipts = new Set(poolMessages ? poolMessages.split(' ') : []);
    async function read() {
      if (!threadId) return;
      const observedReceipts = readReceipts();
      const watchers = keys.map(({ id, key }) => ({ id, apply: watchCommentReceipt(key, true, retry.confirmationFloor(id)) }));
      let failed = false;
      let confirmConflict = false;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
        const items = await readCommentDeliveryStatuses(client, workingCopyId, threadId, signal);
        if (!controller.signal.aborted) {
          const incoming = new Map(items.map(({ messageId, dispatch }) => [messageId, dispatch]));
          const conflicts = new Map<string, CommentReceiptConflict>();
          for (const { id, apply } of watchers) {
            const conflict = apply(incoming.get(id));
            if (conflict) conflicts.set(id, conflict);
          }
          for (const [key, dispatch] of readReceipts()) {
            if (dispatch !== observedReceipts.get(key) && 'delivery' in dispatch && dispatch.delivery.phase === 'settled') {
              refreshRejectedAgentTarget(client, workingCopyId, dispatch.destination, dispatch.delivery.code);
            }
          }
          confirmConflict = retry.confirmNewConflicts(conflicts);
          setResult(previous => ({
            scope, items: previous?.scope === scope ? mergeDeliveryStatuses(previous.items, items) : items,
          }));
          for (const { messageId, dispatch } of items) {
            if (isSentComment(dispatch) || 'delivery' in dispatch &&
              dispatch.delivery.phase === 'settled' && dispatch.delivery.status === 'queued') missingPoolReceipts.delete(messageId);
          }
        }
      } catch {
        failed = true;
      } finally {
        for (const { apply } of watchers) apply.close();
        if (!controller.signal.aborted) {
          const currentReceipts = readReceipts();
          const pending = confirmConflict || keys.some(({ key }) => isDeliveryInProgress(key)) ||
            [...currentReceipts.values()].some(awaitingReceipt);
          const pendingAdvanced = failed && hasNewPendingCommentReceipt(observedReceipts, currentReceipts);
          const delay = retry.delay({ failed, missingPoolReceipt: missingPoolReceipts.size > 0, pending, pendingAdvanced });
          if (delay !== undefined) timer = setTimeout(readWhenVisible, delay);
        }
      }
    }
    function readWhenVisible() {
      if (!document.hidden) void read();
      else timer = setTimeout(readWhenVisible, 2000);
    }
    function resumeAfterFailure() {
      if (!document.hidden && retry.resume()) void read();
    }
    // A pool check may publish a newer pending receipt while this poll has no scheduled work.
    const unsubscribePending = subscribePendingCommentReceipts(readReceipts, () => {
      if (retry.resume('pending-receipt')) readWhenVisible();
    });
    window.addEventListener('focus', resumeAfterFailure);
    window.addEventListener('online', resumeAfterFailure);
    document.addEventListener('visibilitychange', resumeAfterFailure);
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
      unsubscribePending();
      window.removeEventListener('focus', resumeAfterFailure);
      window.removeEventListener('online', resumeAfterFailure);
      document.removeEventListener('visibilitychange', resumeAfterFailure);
    };
  }, [client, workingCopyId, threadId, scope, refresh, activeDispatches, poolMessages, keys, readReceipts]);
  const loaded = result?.scope === scope;
  const lastRead = new Map(loaded ? result.items.map(({ messageId, dispatch }) => [messageId, dispatch]) : []);
  const items = keys.flatMap(({ id, key }) => {
    const dispatch = displayedCommentReceipt(receipts.get(key), lastRead.get(id));
    return dispatch ? [{ messageId: id, dispatch }] : [];
  });
  return { items, loaded, reload: () => setRefresh(value => value + 1) };
}

export function commentDeliveryLabel(dispatch: CommentDispatch | undefined, language: 'en' | 'ru', sending = false) {
  const copy = agentDeliveryCopy[language];
  if (sending) return { text: copy.sending, status: 'sending', retryable: false };
  if (!dispatch) return { text: copy.couldNotRequest, status: 'failed', retryable: true };
  if (!('delivery' in dispatch)) {
    if (dispatch.status === 'queued') return { text: copy.sending, status: 'queued', retryable: false };
    if (dispatch.status === 'delivered') return { text: copy.delivered + ' · ' + dispatch.targetName, status: 'delivered', retryable: false };
    const uncertain = dispatch.errorCode === 'delivery_unknown';
    return { text: uncertain ? copy.unknown : copy.failed, status: uncertain ? 'unknown' : 'failed', retryable: !uncertain };
  }
  const { delivery, destination } = dispatch;
  if (delivery.phase !== 'settled') return { text: copy[delivery.phase], status: delivery.phase, retryable: false };
  if (delivery.status === 'accepted' || delivery.status === 'queued') {
    const provider = providerLabel(destination.providerId, destination.instanceId);
    const t3 = destination.providerId === 't3code';
    const status = t3 ? delivery.status : 'delivered';
    return { text: copy[status] + ' · ' + provider + (t3 ? ' · ' + dispatch.targetLabel : ''), status, retryable: false };
  }
  return { text: copy[delivery.status], status: delivery.status, retryable: delivery.retryable,
    detail: delivery.status === 'unknown' && destination.providerId === 't3code'
      ? copy.checkThread : delivery.status === 'failed' ? deliveryErrorLabel(delivery.code, language) : undefined };
}

export function CommentDeliveryStatus({ client, workingCopyId, threadId, messageId, dispatch, onRetry, poolBlocksRetry, poolSending }: {
  client: DesignClient; workingCopyId: string; threadId: string; messageId: string;
  dispatch?: CommentDispatch; onRetry(): void;
  poolBlocksRetry?: () => boolean;
  poolSending?: boolean | undefined;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const key = deliveryFailureKey(workingCopyId, threadId, messageId, client.personalOwnerId);
  const intent = useDeliveryFailure(key);
  const pending = useDeliveryInProgress(key);
  if (!dispatch && !intent && !pending && !poolSending) return null;
  const poolReserved = poolBlocksRetry?.() ?? false;
  const reported = commentDeliveryLabel(dispatch, language, pending || poolSending);
  const { text, status, retryable, detail } = poolReserved && reported.retryable
    ? { text: copy.preparing, status: 'preparing', retryable: false, detail: undefined }
    : reported;
  const evidence = dispatch && 'evidence' in dispatch ? dispatch.evidence : undefined;

  async function retry() {
    if (busy || isDeliveryInProgress(key) || poolBlocksRetry?.()) return;
    if (status === 'unknown' && !confirm) { setConfirm(true); return; }
    setBusy(true);
    setConfirm(false);
    setError(false);
    try {
      const version = dispatch ? 'schemaVersion' in dispatch ? 2 : 1 : intent?.version ?? 1;
      await dispatchSaved(client, workingCopyId, threadId, messageId, version, dispatch ? undefined : intent, true);
    } catch { setError(true); }
    finally { onRetry(); setBusy(false); }
  }

  return (
    <div className="comment-delivery-status" data-delivery-status={status}>
      <small role={status === 'failed' ? 'alert' : 'status'}>{text}</small>
      {retryable && !poolReserved && <Button variant="ghost" disabled={busy || pending} onClick={() => void retry()}>{confirm ? copy.confirmRetry : copy.retry}</Button>}
      {(confirm || detail) && <small className="agent-picker-hint">{confirm ? copy.checkBeforeRetry : detail}</small>}
      {evidence?.items.some(item => item.mode === 'mcp-resource') && <small className="agent-picker-hint">{copy.resource}</small>}
      {evidence?.items.some(item => item.mode === 'unavailable') && <small className="agent-picker-hint">{copy.missingImage}</small>}
      {error && <Notice error>{copy.couldNotRequest}</Notice>}
    </div>
  );
}
