import { randomUUID } from 'node:crypto';
import { agentDispatchSchema, type AgentDispatch } from '../../contracts/agent-targets.js';
import type { AgentDeliveryReceipt, AgentDeliveryState } from '../../contracts/agent-delivery.js';
import { agentDeliveryErrorSchema } from '../../contracts/agent-providers.js';
import { canRetryDelivery, toLegacyDispatch } from '../../shared/agent-dispatch.js';
import { conflictingOrcaProof, receiptOrcaIdentity, receiptTargetKey, type DispatchReceipt } from './receipts.js';
import type { LegacyChannels } from './legacy-channels.js';

const owners = new Set<string>();
export class ReceiptLifecycle {
  readonly owner = 'process-' + process.pid + '-' + randomUUID();
  constructor(private readonly channels: LegacyChannels) { owners.add(this.owner); }
  close() { owners.delete(this.owner); }

  stalled(receipt: DispatchReceipt): boolean {
    if (receipt.targetId === 'host-bridge' && !receipt.owner.startsWith('process-')) {
      return Date.now() - Date.parse(receipt.updatedAt) > 30_000;
    }
    if (receipt.targetId.startsWith('orca-')) {
      const identity = receiptOrcaIdentity(receipt);
      return !identity || conflictingOrcaProof(receipt) || !this.channels.hasBridge(receipt.targetId, receipt.recipient, identity);
    }
    if (!receipt.connector && receipt.owner === this.owner) return false;
    const pid = Number(/^process-(\d+)-/.exec(receipt.owner)?.[1]);
    if (!Number.isSafeInteger(pid) || pid < 1) return true;
    if (pid === process.pid) return !owners.has(receipt.owner);
    try { process.kill(pid, 0); return false; }
    catch (error) {
      return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH');
    }
  }

  expirePreparation(receipt: DispatchReceipt): DispatchReceipt {
    if (receipt.status !== 'queued' || receipt.started || !this.stalled(receipt)) return receipt;
    const delivery = { phase: 'settled', status: 'failed', code: 'delivery_failed', retryable: true } as const;
    return { ...receipt, ...toLegacyDispatch(delivery), updatedAt: new Date().toISOString(),
      ...(receipt.connector ? { connector: { ...receipt.connector, delivery } } : {}) };
  }

  state(receipt: DispatchReceipt): AgentDeliveryState {
    if (receipt.connector?.delivery.phase === 'settled') return receipt.connector.delivery;
    if (receipt.status === 'queued') {
      // A preparation becomes failed only after its owner can no longer claim it under the receipt lock.
      if (!receipt.started) return { phase: 'preparing' };
      return this.stalled(receipt) ? { phase: 'settled', status: 'unknown', code: 'delivery_unknown', retryable: false } : { phase: 'sending' };
    }
    if (receipt.status === 'delivered') return { phase: 'settled', status: 'accepted', retryable: false, externalMessageId: receipt.externalMessageId };
    const code = agentDeliveryErrorSchema.safeParse(receipt.errorCode).data ?? 'delivery_failed';
    return { phase: 'settled', status: code === 'delivery_unknown' ? 'unknown' : 'failed', code, retryable: code !== 'delivery_unknown' };
  }

  retryable(receipt: DispatchReceipt): boolean { return canRetryDelivery(this.state(receipt)); }

  legacy(receipt: DispatchReceipt, stalled = false): AgentDispatch {
    const status = receipt.connector || stalled ? toLegacyDispatch(this.state(receipt)) : receipt;
    return agentDispatchSchema.parse({
      dispatchId: receipt.dispatchId, targetId: receipt.targetId, targetName: receipt.targetName,
      status: status.status, updatedAt: receipt.updatedAt, externalMessageId: status.externalMessageId, errorCode: status.errorCode,
    });
  }

  versionTwo(receipt: DispatchReceipt): AgentDeliveryReceipt {
    return {
      schemaVersion: 2, dispatchId: receipt.dispatchId, messageId: receipt.messageId, updatedAt: receipt.updatedAt,
      attempt: receipt.attempt, targetLabel: receipt.connector?.label ?? receipt.targetName,
      destination: receiptTargetKey(receipt),
      delivery: this.state(receipt), evidence: receipt.connector?.evidence,
    };
  }
}
