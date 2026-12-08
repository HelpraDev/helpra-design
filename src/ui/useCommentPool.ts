import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { AgentDeliveryState } from '../contracts/agent-delivery.js';
import { maxCommentPoolItems, replyDeliveryConflict, type CommentPoolRequest } from '../contracts/comment-pool.js';
import type { AgentTarget } from '../contracts/agent-providers.js';
import type { Thread } from '../contracts/review.js';
import { keyOfTarget } from '../shared/agent-dispatch.js';
import { dispatchSaved, useAgentDelivery } from './agentDelivery.js';
import type { DesignClient } from './api.js';
import { ApiError } from './ApiError.js';
import { reconcileCanvasTaskDelivery, sendCanvasTask } from './canvasTaskDelivery.js';
import { commentPoolCopy, sentCommentCount } from './commentPoolCopy.js';
import { deliveryFailureKey, replyAwaitingReceipt, replyDeliveryBlocked, replyDeliveryConfirmed, type DeliveryIntent,
  useCommentDeliveryRevision } from './commentDeliveryFailures.js';
import { poolItemKey, poolItemTarget, poolRequestKeys, poolRequestThreads } from './commentPoolItems.js';
import { refreshPoolReplyReceipts } from './commentPoolReceipts.js';
import { canvasArtboardIds, commentPoolStore, eligiblePoolMessage,
  type PoolDeliveryOutcome, type PoolDispatchOutcome, type PoolLookupOutcome } from './commentPoolState.js';
import { useCanvasSurface } from './external/canvas-surface.js';
import { hasProjectPermission } from './external/useProjectAccess.js';
import { commentsSchema, type Comments, type OpenProject, type Topology } from './models.js';
import { currentLanguage } from './workbenchI18n.js';
import { commentSaveTimeoutMs } from './commentDeadline.js';

function isPoolTarget(target: AgentTarget, mode: DesignClient['identity']): boolean {
  if (!target.selectable) return false;
  if (target.providerId === 'host') return mode?.mode === 'local' && target.transport === 'host-bridge';
  if (target.providerId !== 'orca' && target.providerId !== 't3code') return false;
  return mode?.mode === 'external' ? target.transport === 'personal-bridge' : mode?.mode === 'local' && target.transport === 'local-cli';
}

function poolDeliveryOutcome(state: AgentDeliveryState): PoolDeliveryOutcome {
  if (state.phase !== 'settled') return 'unconfirmed';
  if (state.status === 'accepted' || state.status === 'queued') return 'delivered';
  if (state.status === 'unknown' && !state.retryable) return 'unknown';
  return state.status === 'failed' ? 'failed' : 'unconfirmed';
}

export interface CommentPool {
  count: number;
  sending: boolean;
  full: boolean;
  canSend: boolean;
  readyToSendPool: boolean;
  recipientPicker?: ReturnType<typeof useAgentDelivery>;
  canToggle(thread: Thread, replyId?: string): boolean;
  has(threadId: string, replyId?: string): boolean;
  isSending(threadId: string, replyId?: string): boolean;
  hasThread(threadId: string): boolean;
  wasSent(threadId: string, replyId?: string): boolean;
  blocksReply(threadId: string, replyId: string): boolean;
  toggle(thread: Thread, replyId?: string): void;
  toggleThread(thread: Thread, unsent: ReadonlyArray<string | undefined>): void;
  clear(): void;
  send(): void;
  saved(thread: Thread, intent: 'queue' | DeliveryIntent, replyId?: string): Promise<void>;
}

export type CommentPoolStatus = Pick<CommentPool, 'sending' | 'hasThread' | 'wasSent'>;

interface Options {
  client: DesignClient;
  project: OpenProject;
  canvasId: string;
  topology: Topology;
  topologyReady: boolean;
  comments: Comments | null;
  onRefresh(thread: Thread): Promise<boolean>;
  onNotice(text: string): void;
}

export function useCommentPool({ client, project, canvasId, topology, topologyReady, comments, onRefresh, onNotice }: Options): {
  pool?: CommentPool;
  poolStatus: CommentPoolStatus;
} {
  const { workingCopyId, contentRevision } = project;
  const { visible } = useCanvasSurface();
  const personal = client.identity?.mode === 'external';
  const canReview = visible && client.can('design_reply_comment') && hasProjectPermission(client, 'comments.write');
  const delivery = useAgentDelivery(client, workingCopyId, canReview, { poll: false });
  const target = delivery.target && isPoolTarget(delivery.target, client.identity) ? delivery.target : undefined;
  const store = commentPoolStore(client.personalOwnerId, workingCopyId, canvasId);
  const { ids, sending, attempt, reconcileOnly, sentIds } = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const retainedLocalPool = client.identity?.mode === 'local' && (ids.length > 0 || attempt || reconcileOnly);
  const enabled = Boolean(canvasId && canReview && (retainedLocalPool || delivery.connectedTargets.some(item => isPoolTarget(item, client.identity))));
  const deliveryRevision = useCommentDeliveryRevision();
  const directDeliveryKey = useCallback((key: string) => {
    const { threadId, replyId } = poolItemTarget(key);
    return replyId ? deliveryFailureKey(workingCopyId, threadId, replyId, client.personalOwnerId) : undefined;
  }, [workingCopyId, client.personalOwnerId]);
  function blockedByDirect(key: string): boolean {
    const deliveryKey = directDeliveryKey(key);
    return Boolean(deliveryKey && replyDeliveryBlocked(deliveryKey));
  }
  const activeScope = useRef({ store, enabled });
  activeScope.current = { store, enabled };
  const boards = useMemo(() => canvasArtboardIds(topology, canvasId), [topology, canvasId]);
  const eligible = useCallback((thread: Thread, replyId?: string) => eligiblePoolMessage(thread, boards, personal, replyId), [boards, personal]);
  const visibleComments = comments?.workingCopyId === workingCopyId ? comments : null;
  const scopedComments = visibleComments?.contentRevision === contentRevision ? visibleComments : null;
  const known = useMemo(() => new Map(visibleComments?.threads.map(({ thread }) => [thread.id, thread])), [visibleComments]);
  const available = ids.filter(key => !blockedByDirect(key));
  const items = ids.flatMap(key => {
    const { threadId, replyId } = poolItemTarget(key);
    const thread = known.get(threadId);
    return thread && eligible(thread, replyId) ? [{ key, threadId, version: thread.threadVersion }] : [];
  });
  const queued = items.filter(item => !blockedByDirect(item.key));
  const queuedIds = new Set(queued.map(item => item.key));
  const queuedThreads = new Set(queued.map(item => item.threadId));
  const needsReceipt = useCallback((key: string) => {
    const deliveryKey = directDeliveryKey(key);
    return Boolean(deliveryKey && replyAwaitingReceipt(deliveryKey));
  }, [directDeliveryKey]);
  const awaitingReceipt = ids.some(needsReceipt);

  const confirmedByServer = useCallback((key: string) => {
    const deliveryKey = directDeliveryKey(key);
    return Boolean(deliveryKey && replyDeliveryConfirmed(deliveryKey));
  }, [directDeliveryKey]);
  useEffect(() => {
    const confirmed = ids.filter(confirmedByServer);
    if (confirmed.length) void store.remove(new Set(confirmed));
  }, [confirmedByServer, deliveryRevision, ids, store]);

  useEffect(() => {
    if (!enabled || !ids.some(key => poolItemTarget(key).replyId)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll(keys: readonly string[]) {
      await refreshPoolReplyReceipts(client, workingCopyId, keys, controller.signal);
      if (controller.signal.aborted) return;
      const pending = ids.filter(needsReceipt);
      if (pending.length) timer = setTimeout(() => void poll(pending), 2000);
    }
    void poll(ids);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [awaitingReceipt, client, enabled, ids, needsReceipt, workingCopyId]);

  useEffect(() => {
    if (!enabled || !topologyReady || !scopedComments || scopedComments.nextCursor || !ids.length) return;
    const invalid = new Set<string>();
    const absent = new Map<string, string[]>();
    for (const key of ids) {
      const { threadId, replyId } = poolItemTarget(key);
      const thread = known.get(threadId);
      if (!thread || (replyId && !thread.messages.some(message => message.id === replyId))) {
        absent.set(threadId, [...(absent.get(threadId) ?? []), key]);
      }
      else if (!eligible(thread, replyId)) invalid.add(key);
    }
    if (invalid.size) { void store.remove(invalid); return; }
    if (!absent.size) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const found: Thread[] = [];
      for (const [threadId, keys] of absent) {
        if (signal.aborted) return;
        try {
          const page = await client.operation('design_list_comments', { workingCopyId, threadId, waitForOriginals: false }, commentsSchema, signal);
          if (signal.aborted || page.workingCopyId !== workingCopyId || page.contentRevision !== contentRevision) return;
          const thread = page.threads.find(entry => entry.thread.id === threadId)?.thread;
          if (thread) found.push(thread);
          for (const key of keys) {
            if (!thread || !eligible(thread, poolItemTarget(key).replyId)) invalid.add(key);
          }
        } catch { /* Keep the saved marker until its current status is available. */ }
      }
      if (signal.aborted) return;
      if (invalid.size) await store.remove(invalid);
      await Promise.all(found.map(thread => onRefresh(thread)));
    })();
    return () => controller.abort();
  }, [client, contentRevision, eligible, enabled, ids, known, onRefresh, scopedComments, store, topologyReady, workingCopyId]);

  function notice(text: string): void {
    if (activeScope.current.store === store) onNotice(text);
  }

  function canEditPool(): boolean {
    return activeScope.current.store === store && activeScope.current.enabled && !store.snapshot().sending;
  }

  async function dispatchAttempt(request: CommentPoolRequest): Promise<PoolDispatchOutcome> {
    try {
      return poolDeliveryOutcome(await sendCanvasTask(client, workingCopyId, request, delivery.sessionIde, delivery.followCurrent));
    } catch (reason) {
      if (!(reason instanceof ApiError) || reason.status === undefined || reason.status < 400 || reason.status >= 500) return 'unconfirmed';
      const receipt = await lookupAttempt(request.operationId).catch(() => 'unconfirmed' as const);
      if (receipt === 'fenced' && reason.code === replyDeliveryConflict) return 'conflict';
      return receipt === 'fenced' ? 'failed' : receipt;
    }
  }

  async function lookupAttempt(operationId: string): Promise<PoolLookupOutcome> {
    const receipt = await reconcileCanvasTaskDelivery(client, workingCopyId, operationId);
    return receipt === 'fenced' ? receipt : poolDeliveryOutcome(receipt);
  }

  async function send(): Promise<void> {
    if (!canEditPool()) return;
    const draft = target && topologyReady && queued.length ? {
      expectedRevision: contentRevision, canvasId, destination: keyOfTarget(target),
      threads: poolRequestThreads(items),
    } : undefined;
    const copy = commentPoolCopy[currentLanguage()];
    try {
      const result = await store.submit(draft, dispatchAttempt, lookupAttempt, {
        blocked: blockedByDirect,
        refresh: keys => refreshPoolReplyReceipts(client, workingCopyId, keys),
      });
      if (!result) return;
      notice(result.status === 'delivered' ? sentCommentCount(currentLanguage(), result.count) : copy[result.status]);
    } catch { notice(copy.unconfirmed); }
  }

  async function sendNow(thread: Thread, intent: DeliveryIntent, replyId?: string): Promise<void> {
    const copy = commentPoolCopy[currentLanguage()];
    const message = replyId ? thread.messages.find(item => item.id === replyId) : thread.messages[0];
    if (!message) { notice(copy.immediateFailed); return; }
    try {
      const result = await dispatchSaved(client, workingCopyId, thread.id, message.id, intent.version, intent);
      if ('delivery' in result ? result.delivery.phase === 'settled' && ['failed', 'unknown'].includes(result.delivery.status)
        : result.status === 'failed') notice(copy.immediateFailed);
    } catch { notice(copy.immediateFailed); }
  }

  async function add(keys: readonly string[]): Promise<void> {
    const blocked = (key: string) => Boolean(poolItemTarget(key).replyId && (blockedByDirect(key) || store.blocksReply(key)));
    const candidates = keys.filter(key => !blocked(key));
    if (!candidates.length) return;
    const copy = commentPoolCopy[currentLanguage()];
    try {
      if (!await store.addItems(candidates, blocked, AbortSignal.timeout(commentSaveTimeoutMs)) &&
        candidates.some(key => !blocked(key) && !store.snapshot().ids.includes(key))) notice(copy.full);
    } catch { notice(copy.addFailed); }
  }

  async function addExisting(threadId: string, replies: ReadonlyArray<string | undefined>): Promise<void> {
    // Direct request activity is tab-local. Check the saved receipt before queuing an existing reply.
    const keys = replies.map(id => poolItemKey(threadId, id));
    await refreshPoolReplyReceipts(client, workingCopyId, keys);
    if (!canEditPool()) return;
    await add(keys);
  }

  function canToggle(thread: Thread, replyId?: string): boolean {
    if (!eligible(thread, replyId)) return false;
    if (!replyId) return true;
    const key = poolItemKey(thread.id, replyId);
    return !blockedByDirect(key) && (!store.blocksReply(key) || queuedIds.has(key));
  }

  const poolStatus: CommentPoolStatus = {
    sending,
    hasThread: threadId => queuedThreads.has(threadId),
    wasSent: (threadId, replyId) => {
      const key = poolItemKey(threadId, replyId);
      return Boolean(sentIds?.includes(key) || confirmedByServer(key));
    },
  };
  const sendingKeys = new Set(sending ? attempt ? poolRequestKeys(attempt.threads) : reconcileOnly?.threadIds : undefined);
  const poolTargets = delivery.targets.filter(item => isPoolTarget(item, client.identity));
  const poolOrcaChoices = poolTargets.filter(item => item.providerId === 'orca');
  const localOrcaChoices = client.identity?.mode === 'local' &&
    (poolOrcaChoices.length > 1 || poolOrcaChoices.length > 0 && !target ||
      delivery.data.selectionState === 'stale' && delivery.data.selectedTarget?.providerId === 'orca');
  const pool: CommentPool | undefined = enabled ? {
    ...poolStatus,
    count: queued.length, full: ids.length >= maxCommentPoolItems, canSend: Boolean(target) && topologyReady,
    readyToSendPool: Boolean(attempt || reconcileOnly || target && topologyReady && queued.length === available.length),
    recipientPicker: localOrcaChoices ? { ...delivery, targets: poolTargets, target, available: poolTargets.length > 0 } : undefined,
    has: (threadId, replyId) => queuedIds.has(poolItemKey(threadId, replyId)),
    isSending: (threadId, replyId) => sendingKeys.has(poolItemKey(threadId, replyId)),
    blocksReply: (threadId, replyId) => store.blocksReply(poolItemKey(threadId, replyId)),
    canToggle,
    toggle: (thread, replyId) => {
      if (!canEditPool() || !eligible(thread, replyId)) return;
      const key = poolItemKey(thread.id, replyId);
      if (store.snapshot().ids.includes(key)) void store.remove(new Set([key]));
      else void addExisting(thread.id, [replyId]);
    },
    toggleThread: (thread, unsent) => {
      if (!canEditPool()) return;
      const matches = store.snapshot().ids.filter(key => poolItemTarget(key).threadId === thread.id);
      if (matches.length) void store.remove(new Set(matches));
      else void addExisting(thread.id, unsent.filter(replyId => eligible(thread, replyId)));
    },
    clear: () => { if (canEditPool()) void store.clear(); },
    send: () => { void send(); },
    saved: async (thread, intent, replyId) => {
      if (intent !== 'queue') await sendNow(thread, intent, replyId);
      else if (eligible(thread, replyId)) await add([poolItemKey(thread.id, replyId)]);
    },
  } : undefined;
  return { pool, poolStatus };
}
