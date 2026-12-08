import type { DesignClient } from '../api.js';
import { agentDeliveryCopy, providerLabel } from '../agentDeliveryCopy.js';
import { Button } from '../primitives.js';
import { useWorkbenchLanguage } from '../workbenchI18n.js';
import { dismissSupersededApproval, resumeApprovalDelivery, useApprovalDeliveryActive,
  type ApprovalHandoff, type PendingApprovalHandoff } from './useApprovalDelivery.js';

function recipient(item: PendingApprovalHandoff): string {
  if (item.targetLabel) return item.targetLabel;
  const { intent } = item;
  if ('poolCanvasId' in intent) return '';
  if (intent.version === 2) return providerLabel(intent.destination.providerId, intent.destination.instanceId) + ' · ' + intent.destination.targetRef;
  const destination = intent.destination;
  if ('hostTarget' in destination) return destination.hostTarget ?? '';
  return [destination.ideId, destination.targetRef].filter(Boolean).join(' · ');
}

const labels = {
  ru: { pool: 'Сохранить в пул', poolRetry: 'Заметка сохранена. Не удалось добавить обсуждение в пул.',
    superseded: 'У макета новая ревизия. Эта заметка не была отправлена.', dismiss: 'Открыть актуальную ревизию' },
  en: { pool: 'Save to pool', poolRetry: 'The note was saved. The discussion could not be added to the pool.',
    superseded: 'A newer revision replaced this note before it was sent.', dismiss: 'Open current revision' },
};

export function PendingApprovalDelivery({ client, workingCopyId, item, busy, onComplete, onDismiss, children }: {
  client: DesignClient; workingCopyId: string; item: PendingApprovalHandoff; busy?: boolean;
  onComplete?: (item: Extract<ApprovalHandoff, { phase: 'discussion' }>) => void; onDismiss?: () => void;
  children?: (notice: ReactNode, action: ReactNode) => ReactNode;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = agentDeliveryCopy[language];
  const active = useApprovalDeliveryActive(client, workingCopyId, item.operationId);
  const pooled = 'poolCanvasId' in item.intent;
  const pending = active || busy;
  const superseded = item.phase === 'superseded';
  const mode = pooled ? labels[language].pool : [copy.send, recipient(item)].filter(Boolean).join(' · ');
  const message = superseded ? labels[language].superseded : pending ? copy.approvalPreparing : item.phase === 'saving' ? copy.approvalSave
    : item.phase === 'prepared' && pooled ? labels[language].poolRetry : copy.approvalPending;
  const notice = <div className="approval-delivery-item approval-delivery-pending" role={pending ? 'status' : 'alert'}>
    <strong>{mode}</strong>
    <small>{message}</small>
  </div>;
  const action = <Button type="button" variant="ghost" disabled={pending} onClick={() => {
    if (superseded) {
      if (dismissSupersededApproval(client, workingCopyId, item.operationId)) onDismiss?.();
    } else {
      void resumeApprovalDelivery(client, workingCopyId, item).then(result => {
        if (result) onComplete?.(result);
      }, () => undefined);
    }
  }}>{superseded ? labels[language].dismiss : copy.retry}</Button>;
  return children ? children(notice, action) : <div className="approval-delivery-item">
    {notice}
    {action}
  </div>;
}
import type { ReactNode } from 'react';
