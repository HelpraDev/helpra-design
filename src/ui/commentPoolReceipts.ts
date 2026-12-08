import { blocksReplyDelivery } from '../shared/agent-dispatch.js';
import { readCommentDeliveryStatuses } from './agentDelivery.js';
import type { DesignClient } from './api.js';
import { deliveryFailureKey, watchCommentReceipt } from './commentDeliveryFailures.js';
import { poolItemTarget } from './commentPoolItems.js';

type ReceiptTarget = { key: string; releaseFloor?: string };

export async function refreshPoolReplyReceipts(client: DesignClient, workingCopyId: string, keys: readonly string[], signal?: AbortSignal) {
  const byThread = new Map<string, Map<string, ReceiptTarget>>();
  for (const key of keys) {
    const { threadId, replyId } = poolItemTarget(key);
    if (!replyId) continue;
    let replies = byThread.get(threadId);
    if (!replies) {
      replies = new Map();
      byThread.set(threadId, replies);
    }
    replies.set(replyId, { key: deliveryFailureKey(workingCopyId, threadId, replyId, client.personalOwnerId) });
  }
  if (!byThread.size) return { confirmedFailure: false };

  const timeout = AbortSignal.timeout(3000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const failures = await Promise.all([...byThread].map(async ([threadId, replies]) => {
    async function read(selected: ReadonlyMap<string, ReceiptTarget>) {
      const watchers = [...selected].map(([id, { key, releaseFloor }]) => ({
        id, key, update: watchCommentReceipt(key, true, releaseFloor),
      }));
      try {
        const statuses = await readCommentDeliveryStatuses(client, workingCopyId, threadId, deadline);
        if (deadline.aborted) return;
        const byMessage = new Map(statuses.map(({ messageId, dispatch }) => [messageId, dispatch]));
        const conflicts = new Map<string, ReceiptTarget>();
        let failed = false;
        for (const { id, key, update } of watchers) {
          const dispatch = byMessage.get(id);
          const conflict = update(dispatch);
          if (conflict) conflicts.set(id, { key, releaseFloor: conflict.releaseFloor });
          else if (dispatch && !blocksReplyDelivery(dispatch)) failed = true;
        }
        return { conflicts, failed };
      } finally {
        for (const { update } of watchers) update.close();
      }
    }
    try {
      const initial = await read(replies);
      if (!initial || !initial.conflicts.size) return initial?.failed;
      // Confirm ambiguous receipts once, within the original deadline.
      const confirmed = await read(initial.conflicts);
      if (confirmed && !confirmed.conflicts.size) return initial.failed || confirmed.failed;
    } catch { return; }
  }));
  return { confirmedFailure: failures.every(result => result !== undefined) && failures.includes(true) };
}
