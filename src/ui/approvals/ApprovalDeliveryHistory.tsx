import type { DesignClient } from '../api.js';
import { agentDeliveryCopy } from '../agentDeliveryCopy.js';
import { CommentDeliveryStatus, useCommentDeliveryStatuses } from '../CommentDeliveryStatus.js';
import { useWorkbenchLanguage } from '../workbenchI18n.js';
import { PendingApprovalDelivery } from './PendingApprovalDelivery.js';
import { useApprovalDelivery, type ApprovalHandoff } from './useApprovalDelivery.js';

function HandoffStatus({ item, workingCopyId, client }: {
  item: Extract<ApprovalHandoff, { phase: 'discussion' }>; workingCopyId: string; client: DesignClient;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const { comment } = item;
  const pooled = 'poolCanvasId' in item.intent;
  const statuses = useCommentDeliveryStatuses(client, workingCopyId, pooled ? undefined : comment.threadId, { messageId: comment.messageId });
  const link = new URLSearchParams({ workingCopyId, artboardId: item.artboardId, threadId: comment.threadId });
  return <div className="approval-delivery-item">
      <a href={'/?' + link.toString()}>{copy.discussion}</a>
      {!pooled && <CommentDeliveryStatus client={client} workingCopyId={workingCopyId} threadId={comment.threadId}
        messageId={comment.messageId} dispatch={statuses.items.find(status => status.messageId === comment.messageId)?.dispatch}
        onRetry={statuses.reload} />}
  </div>;
}

export function ApprovalDeliveryHistory({ client, workingCopyId, artboardId, busy, excludedOperationId }: {
  client?: DesignClient; workingCopyId?: string; artboardId?: string; busy?: boolean; excludedOperationId?: string;
}) {
  const history = useApprovalDelivery(client, workingCopyId);
  if (!client || !workingCopyId) return null;
  const items = history.filter(item => (!artboardId || item.artboardId === artboardId) && item.operationId !== excludedOperationId);
  if (!items.length) return null;
  return <div className="approval-delivery-history">
    {items.map(item => item.phase === 'discussion'
      ? <HandoffStatus key={item.operationId} item={item} client={client} workingCopyId={workingCopyId} />
      : <PendingApprovalDelivery key={item.operationId} item={item} client={client} workingCopyId={workingCopyId} busy={busy} />)}
  </div>;
}
