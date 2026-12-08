import type { ServerResponse } from 'node:http';
import type { ConnectorOutcome } from '../../contracts/agent-delivery.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import type { LegacyChannels } from './legacy-channels.js';
import { conflictingOrcaProof, orcaProofKind, receiptOrcaIdentity, type DispatchReceipt, type DispatchReceipts } from './receipts.js';

export async function replayOrcaBridge({ targetId, targetRef, response, receipts, channels, prepare, claim, complete }: {
  targetId: string; targetRef: string; response: ServerResponse; receipts: DispatchReceipts; channels: LegacyChannels;
  prepare(receipt: DispatchReceipt): Promise<AgentCommentDispatchPayload>;
  claim(receipt: DispatchReceipt): Promise<DispatchReceipt | undefined>;
  complete(receipt: DispatchReceipt, outcome: ConnectorOutcome | ((current: DispatchReceipt) => ConnectorOutcome)): Promise<DispatchReceipt>;
}) {
  const records = Object.values(await receipts.read()).filter(item =>
    item.targetId === targetId && item.recipient === targetRef && item.status === 'queued');
  for (const receipt of records) {
    if (response.writableEnded || response.destroyed) return;
    const identity = receiptOrcaIdentity(receipt);
    if (!identity || conflictingOrcaProof(receipt) || !channels.hasBridge(targetId, targetRef, identity)) {
      await complete(receipt, current => current.started
        ? { status: 'unknown', code: 'delivery_unknown', retry: 'none' }
        : { status: 'failed', code: 'target_unavailable', retry: 'same-target' });
      continue;
    }
    if (response.writableNeedDrain) return;
    const payload = await prepare(receipt);
    if (response.writableEnded || response.writableNeedDrain || response.destroyed) return;
    const verified = { ...receipt, orcaRecipientProof: orcaProofKind(identity) };
    if ((receipt.started || await claim(verified)) && !channels.offer(targetId, targetRef, payload, receipt.attempt, identity)) {
      await complete(receipt, receipt.started
        ? { status: 'unknown', code: 'delivery_unknown', retry: 'none' }
        : { status: 'failed', code: 'delivery_failed', retry: 'same-target' });
    }
  }
}
