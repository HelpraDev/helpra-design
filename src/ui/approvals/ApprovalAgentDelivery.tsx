import { useEffect } from 'react';
import type { DesignClient } from '../api.js';
import { CommentDeliveryStatus, useCommentDeliveryStatuses } from '../CommentDeliveryStatus.js';
import type { CommentDispatch } from '../commentDeliveryFailures.js';
import type { ApprovalHandoff } from './useApprovalDelivery.js';

export function approvalDeliveryConfirmed(receipt?: CommentDispatch): boolean {
  if (!receipt) return false;
  if (!('delivery' in receipt)) return receipt.status === 'delivered';
  const { delivery } = receipt;
  return delivery.phase === 'settled' && (delivery.status === 'accepted' || delivery.status === 'queued');
}

export function ApprovalAgentDelivery({ client, workingCopyId, item, advanceAllowed, onComplete }: {
  client: DesignClient; workingCopyId: string; item: Extract<ApprovalHandoff, { phase: 'discussion' }>;
  advanceAllowed: boolean;
  onComplete: (artboardId: string, operationId: string) => void;
}) {
  const { threadId, messageId } = item.comment;
  const { items, reload } = useCommentDeliveryStatuses(client, workingCopyId, threadId, { messageId });
  const receipt = items.find(status => status.messageId === messageId)?.dispatch;
  const confirmed = approvalDeliveryConfirmed(receipt);
  const { advanceTo, artboardId, operationId } = item;
  useEffect(() => {
    if (advanceAllowed && advanceTo && confirmed) onComplete(artboardId, operationId);
  }, [advanceAllowed, advanceTo, artboardId, confirmed, onComplete, operationId]);

  return <CommentDeliveryStatus client={client} workingCopyId={workingCopyId} threadId={threadId} messageId={messageId}
    dispatch={receipt} onRetry={reload} />;
}
