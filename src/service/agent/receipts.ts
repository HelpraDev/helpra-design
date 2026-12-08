import { z } from 'zod';
import type { ResolvedAgentTarget, TargetIdentity } from './provider-contract.js';
import { agentDispatchSchema, dispatchIdSchema } from '../../contracts/agent-targets.js';
import { agentDeliveryStateSchema, deliveryEvidenceSchema } from '../../contracts/agent-delivery.js';
import { agentTargetKeySchema, type AgentTargetKey } from '../../contracts/agent-providers.js';
import { DesignError, hashSchema, idSchema } from '../../contracts/common.js';
import { maxCommentPoolItems, replyDeliveryRefSchema } from '../../contracts/comment-pool.js';
import { atomicProjectWrite, entryStat, isMissing, jsonText, readProjectBytes, resolveProjectPath } from '../../project/paths.js';
import { legacyKey } from './legacy-targets.js';
import { acquireAgentStateLock, t3BindingSchema, targetIdentitySchema } from './target-preferences.js';
import { botChatSchema, orcaWorktreeInstanceSchema, sameOrcaBotChat, sameOrcaIdentity, terminalRef, type OrcaIdentity } from './orca-recipient.js';
import { AgentProviderError } from './provider-contract.js';

export const receiptSchema = agentDispatchSchema.extend({
  workingCopyId: idSchema,
  threadId: idSchema,
  messageId: idSchema,
  recipient: z.string(),
  attempt: z.number().int().positive(),
  started: z.boolean(),
  orcaRecipientVerified: z.literal(true).optional(),
  orcaRecipientProof: z.enum(['unproven', 'bot-chat', 'standalone', 'bridge-standalone']).optional(),
  orcaAutomatic: z.literal(true).optional(),
  orcaBotChat: botChatSchema.optional(),
  orcaWorktree: orcaWorktreeInstanceSchema.optional(),
  owner: z.string(),
  canvasTaskHash: hashSchema.optional(),
  poolMessages: z.array(replyDeliveryRefSchema).min(1).max(maxCommentPoolItems).optional(),
  connector: z.strictObject({
    version: z.literal(2),
    key: agentTargetKeySchema,
    label: z.string().max(512),
    identity: targetIdentitySchema.optional(),
    binding: t3BindingSchema.optional(),
    threadVersion: z.number().int().positive(),
    delivery: agentDeliveryStateSchema,
    evidence: deliveryEvidenceSchema.optional(),
  }).optional(),
});
export type DispatchReceipt = z.infer<typeof receiptSchema>;
export function receiptTargetKey(receipt: DispatchReceipt) {
  const recorded = legacyKey(receipt.targetId === 'host-bridge' ? receipt.targetId : receipt.orcaWorktree ?? receipt.targetId,
    receipt.recipient, receipt.targetName);
  return receipt.orcaWorktree || receipt.orcaBotChat || receipt.orcaRecipientProof ? recorded : receipt.connector?.key ?? recorded;
}

export function botChatIdentity(identity?: TargetIdentity) {
  return identity && 'orcaBotChat' in identity ? identity.orcaBotChat : undefined;
}

export function pinVerifiedOrcaRecipient(receipt: DispatchReceipt, { identity, canonicalKey }: ResolvedAgentTarget): DispatchReceipt {
  const original = receiptOrcaIdentity(receipt);
  const proof = orcaProofKind(identity);
  if (!identity || 'projectId' in identity || original && !sameOrcaIdentity(original, identity) ||
    !original && (receipt.attempt > 1 || receipt.targetId.startsWith('orca-')) ||
    receipt.orcaWorktree && receipt.orcaWorktree !== canonicalKey?.instanceId) {
    throw new AgentProviderError('target_changed', 'none');
  }
  const scoped = pinOrcaWorktree(receipt, canonicalKey);
  return {
    ...scoped, orcaRecipientProof: proof, orcaBotChat: botChatIdentity(identity),
    connector: scoped.connector && { ...scoped.connector, identity },
  };
}

export function pinOrcaWorktree(receipt: DispatchReceipt, key?: AgentTargetKey): DispatchReceipt {
  if (receipt.orcaWorktree || key?.providerId !== 'orca' || key.targetRef !== receipt.recipient ||
    !orcaWorktreeInstanceSchema.safeParse(key.instanceId).success) return receipt;
  return {
    ...receipt, orcaWorktree: key.instanceId,
    connector: receipt.connector?.key.providerId === 'orca' ? { ...receipt.connector, key } : receipt.connector,
  };
}

export function orcaProofKind(identity: TargetIdentity | undefined): NonNullable<DispatchReceipt['orcaRecipientProof']> {
  if (!identity || 'projectId' in identity) return 'unproven';
  if ('orcaBotChat' in identity) return 'bot-chat';
  return identity.orcaStandalone === 'bridge' ? 'bridge-standalone' : 'standalone';
}

export function receiptBotChat(receipt: DispatchReceipt) {
  return receipt.orcaBotChat ?? botChatIdentity(receipt.connector?.identity);
}

export function receiptHasStandaloneProof(receipt: DispatchReceipt): boolean {
  if (receipt.orcaRecipientProof === 'bridge-standalone') return receipt.targetId.startsWith('orca-');
  if (receipt.targetId.startsWith('orca-') && !terminalRef.test(receipt.recipient)) return false;
  // A claimed legacy terminal attempt proves use of its handle, which cannot address a bot chat.
  return receipt.orcaRecipientProof === 'standalone' || !receipt.orcaRecipientProof &&
    terminalRef.test(receipt.recipient) && Boolean(receipt.started || receipt.orcaRecipientVerified);
}

export function receiptOrcaIdentity(receipt: DispatchReceipt): OrcaIdentity | undefined {
  const chat = receiptBotChat(receipt);
  if (chat) return { orcaBotChat: chat };
  if (receiptHasStandaloneProof(receipt)) return { orcaStandalone: receipt.targetId.startsWith('orca-') ? 'bridge' : true };
}

export function conflictingOrcaProof(receipt: DispatchReceipt): boolean {
  const pinned = receiptBotChat(receipt);
  const identity = receipt.connector?.identity;
  const connector = botChatIdentity(identity);
  return Boolean(pinned && (receiptHasStandaloneProof(receipt) || identity && 'orcaStandalone' in identity ||
    connector && !sameOrcaBotChat(pinned, connector)));
}
const filename = 'dispatch-receipts.json';
const indexSchema = z.record(dispatchIdSchema, receiptSchema);
const fencePath = (id: string) => 'canvas-task-fences/' + id;
type ReceiptScope = (receipt: DispatchReceipt) => boolean;

export class DispatchReceipts {
  private tail = Promise.resolve();

  constructor(private readonly directory: string, private readonly expirePreparation = (receipt: DispatchReceipt) => receipt) {}

  read() {
    return this.exclusive(() => this.readIndex());
  }

  private async readIndex() {
    try {
      return indexSchema.parse(JSON.parse((await readProjectBytes(this.directory, filename, true)).toString()));
    } catch (error) { if (isMissing(error)) return {}; throw error; }
  }

  async assertCanvasTaskNotFenced(id: string): Promise<void> {
    if (await this.canvasTaskFenced(id)) throw new DesignError('operation_conflict', 'This batch was cancelled before delivery.');
  }

  reconcile(scope: ReceiptScope) {
    // Start the read under the writer lock so inode validation cannot race an atomic replacement.
    return this.exclusive(() => this.readReconciled(scope));
  }

  private async readReconciled(scope?: ReceiptScope) {
    const records = await this.readIndex();
    if (!scope) return records;
    let changed = false;
    for (const [id, receipt] of Object.entries(records)) {
      if (!scope(receipt)) continue;
      const updated = this.expirePreparation(receipt);
      if (updated === receipt) continue;
      records[id] = receiptSchema.parse(updated);
      changed = true;
    }
    if (changed) await atomicProjectWrite(this.directory, filename, jsonText(records), true);
    return records;
  }

  private async canvasTaskFenced(id: string): Promise<boolean> {
    return Boolean(await entryStat(await resolveProjectPath(this.directory, fencePath(id), { internal: true })));
  }

  fenceCanvasTask(id: string, isPending: () => boolean): Promise<DispatchReceipt | 'pending' | 'fenced'> {
    return this.exclusive(async () => {
      const receipt = (await this.readReconciled(item => item.dispatchId === id))[id];
      if (receipt) return receipt;
      if (await this.canvasTaskFenced(id)) return 'fenced';
      if (isPending()) return 'pending';
      // Receipt insertion uses the same lock and refuses a fenced operation.
      await atomicProjectWrite(this.directory, fencePath(id), '', true);
      return 'fenced';
    });
  }

  change(id: string, update: (previous: DispatchReceipt | undefined, records: Readonly<Record<string, DispatchReceipt>>) => DispatchReceipt, options?: {
    checkCanvasTaskFence?: boolean;
    reconcile?: ReceiptScope;
  }): Promise<DispatchReceipt> {
    return this.exclusive(async () => {
      if (options?.checkCanvasTaskFence) await this.assertCanvasTaskNotFenced(id);
      const records = await this.readReconciled(options?.reconcile);
      const next = update(records[id], records);
      if (records[id] !== next) await atomicProjectWrite(this.directory, filename, jsonText({ ...records, [id]: receiptSchema.parse(next) }), true);
      return next;
    });
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const task = this.tail.then(async () => {
      const unlock = await acquireAgentStateLock(this.directory, 'dispatch-receipts.lock');
      try { return await action(); } finally { await unlock(); }
    });
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }
}
