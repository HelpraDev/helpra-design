import { publicSandbox } from './publicSandbox.js';
import { localized } from "./localizedCopy.js";
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { agentDispatchSchema } from '../contracts/agent-targets.js';
import { dispatchSaved } from './agentDelivery.js';
import { deliveryFailureKey, useDeliveryFailure } from './commentDeliveryFailures.js';
import { errorMessage, type DesignClient } from './api.js';
import { Button, Notice } from './primitives.js';
import { useWorkbenchLanguage } from './workbenchI18n.js';

const statusSchema = z.array(z.object({ messageId: z.string(), dispatch: agentDispatchSchema }));

export function useCommentDeliveryStatuses(client: DesignClient, workingCopyId: string, threadId: string) {
  const [items, setItems] = useState<z.infer<typeof statusSchema>>([]);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (publicSandbox) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const statuses = await client.requestJson(
          `/api/working-copies/${encodeURIComponent(workingCopyId)}/comments/${encodeURIComponent(threadId)}/dispatches`,
          { method: 'GET', signal: controller.signal }, statusSchema,
        );
        if (!controller.signal.aborted) setItems(statuses);
      } catch {
        // Discussion content remains available while delivery status reconnects.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 2000);
      }
    }
    setItems([]);
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [client, workingCopyId, threadId, refresh]);
  return { items, reload: () => setRefresh(value => value + 1) };
}

export function CommentDeliveryStatus({ client, workingCopyId, threadId, messageId, dispatch, onRetry }: {
  client: DesignClient; workingCopyId: string; threadId: string; messageId: string;
  dispatch?: z.infer<typeof agentDispatchSchema>; onRetry(): void;
}) {
  const { language } = useWorkbenchLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const failure = useDeliveryFailure(deliveryFailureKey(workingCopyId, threadId, messageId));
  if (!dispatch && !failure) return null;
  const en = language === 'en';
  const unknown = dispatch?.errorCode === 'delivery_unknown';
  const status = dispatch?.status ?? 'failed';
  const label = status === 'queued' ? (en ? 'Sending…' : localized("Отправляется…"))
    : dispatch?.status === 'delivered' ? (en ? 'Delivered' : localized("Отправлено")) + ' · ' + dispatch.targetName
    : unknown ? (en ? 'Delivery could not be confirmed' : localized("Нет подтверждения доставки"))
    : !dispatch ? (en ? 'Could not request delivery' : localized("Не удалось запросить отправку"))
    : (en ? 'Delivery failed' : localized("Не доставлено"));

  async function retry() {
    setBusy(true);
    setError('');
    try {
      await dispatchSaved(client, workingCopyId, threadId, messageId, {
        retry: true, ...(dispatch ? undefined : failure),
      });
      onRetry();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }

  return (
    <div className="comment-delivery-status" data-delivery-status={status}>
      <small role="status">{label}</small>
      {status === 'failed' && !unknown && (
        <Button variant="ghost" disabled={busy} onClick={() => void retry()}>{en ? 'Retry' : localized("Повторить")}</Button>
      )}
      {error && <Notice error>{error}</Notice>}
    </div>
  );
}
