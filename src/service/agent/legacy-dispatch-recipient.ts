import type { LegacyDispatchRequest } from '../../contracts/agent-targets.js';
import type { AgentTargetKey } from '../../contracts/agent-providers.js';
import type { LegacyChannels } from './legacy-channels.js';
import { legacyKey } from './legacy-targets.js';
import { orcaWorktreeInstance } from './orca-editor-tabs.js';
import type { OrcaProvider } from './orca-provider.js';
import { AgentProviderError, type ResolvedAgentTarget, type TargetDiscoveryContext } from './provider-contract.js';
import { botChatIdentity, orcaProofKind, type DispatchReceipt } from './receipts.js';
import { isNativeOrca, isOrcaDelivery, orcaIdentity, orcaWorktreeInstanceSchema } from './orca-recipient.js';
import type { TargetSelection } from './target-selection.js';
import { canonicalRememberedKey, type RememberedTarget } from './target-selection-evidence.js';
import type { TargetPreferences } from './target-preferences.js';

export type DispatchRecipient = Pick<DispatchReceipt,
  'targetId' | 'targetName' | 'recipient' | 'orcaBotChat' | 'orcaWorktree' | 'orcaAutomatic' | 'orcaRecipientProof'>;
type LegacyRecipient = DispatchRecipient & { available: boolean; proof?: ResolvedAgentTarget };

async function verifyLegacyOrca(selection: TargetSelection, prefs: TargetPreferences, scope: TargetDiscoveryContext, requested: AgentTargetKey,
  remembered?: RememberedTarget, automatic = false): Promise<LegacyRecipient> {
  const key = canonicalRememberedKey(requested, remembered);
  const identity = remembered?.conflict ? undefined : remembered?.identity;
  let scopedTarget = key;
  const proof = await selection.resolveTarget(key, { ...scope, requireOrcaDefault: automatic }, identity, prefs, remembered).catch(error => {
    if (!(error instanceof AgentProviderError)) throw error;
    scopedTarget = key.instanceId.startsWith('worktree-') ? key : error.scopedTarget ?? key;
    return undefined;
  });
  const chat = botChatIdentity(identity) ?? botChatIdentity(proof?.identity);
  const instanceId = (proof?.canonicalKey ?? scopedTarget).instanceId;
  return {
    targetId: isNativeOrca(requested) ? 'host-bridge' : requested.instanceId, targetName: 'Orca', recipient: requested.targetRef,
    available: Boolean(proof), proof, orcaAutomatic: automatic ? true : undefined,
    orcaWorktree: remembered?.orcaWorktree ?? orcaWorktreeInstanceSchema.safeParse(instanceId).data,
    orcaBotChat: chat,
    orcaRecipientProof: orcaProofKind(proof?.identity ?? (identity && 'orcaStandalone' in identity ? identity : undefined)),
  };
}

export async function legacyDispatchRecipient(input: LegacyDispatchRequest, scope: TargetDiscoveryContext,
  { orca, channels }: { orca: OrcaProvider; channels: LegacyChannels }, selection: TargetSelection): Promise<LegacyRecipient> {
  if (input.hostTarget) return {
    targetId: 'host-bridge', targetName: input.hostKind === 'orca' ? 'Orca' : 'Desktop', recipient: input.hostTarget, available: true,
  };
  const selected = input.ideId ?? await orca.selectedIde(scope.session);
  if (!selected || selected === 'orca' || selected.startsWith('orca-')) {
    const { prefs, scope: scoped } = await selection.context(scope, input.workingCopyId);
    const observed = selection.observedOrcaDefault(scoped, input.workingCopyId);
    if (input.targetRef) {
      const requested = legacyKey(selected ?? 'orca', input.targetRef);
      const remembered = selection.remembered(scoped, input.workingCopyId, prefs, requested);
      const automatic = selection.requiresCurrentOrcaDefault(scoped, input.workingCopyId, prefs, requested, false);
      if (selected || remembered) return verifyLegacyOrca(selection, prefs, { ...scoped,
        selectedTarget: remembered?.key ?? scope.selectedTarget ?? scoped.selectedTarget },
      requested, remembered, automatic);
    } else if (prefs.selected && isOrcaDelivery(prefs.selected.key)) {
      const key = prefs.selected.key;
      const requested = key.instanceId.startsWith('worktree-') ? legacyKey('orca', key.targetRef) : key;
      return verifyLegacyOrca(selection, prefs, scoped, requested, selection.remembered(scoped, input.workingCopyId, prefs, key));
    } else if (observed?.key.instanceId.startsWith('worktree-')) {
      const remembered = selection.remembered(scoped, input.workingCopyId, prefs, observed.key);
      return verifyLegacyOrca(selection, prefs, scoped, legacyKey('orca', observed.key.targetRef), remembered, true);
    }
  }
  const { targets, complete, defaultTargetRef } = scope.orcaContext || await orca.hasManagedEditor(scope.session)
    ? { targets: [], complete: true, defaultTargetRef: undefined }
    : await orca.inspect(scope.origin, scope.userAgent, 'dispatch', input.workingCopyId);
  const matches = targets.filter(item => !selected || item.ideId === selected);
  const ide = input.targetRef ? matches.find(item => item.currentAgent.targetRef === input.targetRef) : complete
    ? matches.find(item => item.ideId !== 'orca' || item.currentAgent.targetRef === defaultTargetRef) : undefined;
  const webhook = channels.webhookTargetRef;
  if (selected === 'webhook' || (complete && !selected && !matches.length && webhook)) return {
    targetId: 'webhook', targetName: 'Webhook', recipient: input.targetRef ?? webhook ?? '',
    available: Boolean(webhook && (!input.targetRef || input.targetRef === webhook)),
  };
  const chat = ide?.botChat;
  const worktree = ide?.editorWorkspace && ide.editorCopy === input.workingCopyId ? ide.editorWorkspace : undefined;
  return {
    targetId: ide?.ideId ?? selected ?? 'orca', targetName: ide?.ideLabel ?? 'Orca', recipient: input.targetRef ?? ide?.currentAgent.targetRef ?? '',
    orcaWorktree: worktree && orcaWorktreeInstance(worktree, input.workingCopyId),
    orcaAutomatic: worktree && !input.targetRef ? true : undefined,
    orcaBotChat: chat && { bot: chat.bot, chatId: chat.chatId },
    orcaRecipientProof: orcaProofKind(ide && orcaIdentity(ide, ide.ideId.startsWith('orca-') ? 'bridge' : true)),
    available: Boolean(ide && (!input.targetRef || input.targetRef === ide.currentAgent.targetRef)),
  };
}
