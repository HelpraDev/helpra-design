import type { AgentTargetKey } from '../../contracts/agent-providers.js';
import { DesignError } from '../../contracts/common.js';
import { sameAgentTarget } from '../../shared/agent-dispatch.js';
import { isNativeOrca, sameOrcaBotChat, sameOrcaIdentity } from './orca-recipient.js';
import { botChatIdentity, conflictingOrcaProof, receiptBotChat, receiptHasStandaloneProof, receiptOrcaIdentity, receiptTargetKey, type DispatchReceipt } from './receipts.js';
import type { TargetPreferences } from './target-preferences.js';

export function matchesReceiptTarget(receipt: DispatchReceipt, key: AgentTargetKey) {
  const pinned = receiptTargetKey(receipt);
  return sameAgentTarget(pinned, key) || Boolean(receipt.orcaWorktree && pinned.providerId === 'orca' &&
    key.providerId === 'orca' && key.instanceId === 'orca' && key.targetRef === receipt.recipient);
}

export function orcaRetryRecipient(receipt: DispatchReceipt, selection: TargetPreferences['selected']) {
  const chat = receiptBotChat(receipt);
  const standalone = receiptHasStandaloneProof(receipt);
  const connectorKey = receipt.connector?.key;
  const selectedSameTarget = selection && matchesReceiptTarget(receipt, selection.key);
  const selectedChat = botChatIdentity(selection?.identity);
  const selectedStandalone = selection?.identity && 'orcaStandalone' in selection.identity;
  const connectorChangedScope = connectorKey && !matchesReceiptTarget(receipt, connectorKey);
  const selectionChangedScope = selectedSameTarget && selection.orcaWorktree && receipt.orcaWorktree &&
    selection.orcaWorktree !== receipt.orcaWorktree;
  const selectionChangedIdentity = selectedSameTarget && (chat ? selectedStandalone ||
    selectedChat && !sameOrcaBotChat(chat, selectedChat) : standalone && selectedChat);
  if (connectorChangedScope || conflictingOrcaProof(receipt) || selectionChangedIdentity || selectionChangedScope) {
    throw new DesignError('operation_conflict', 'Retry must use the original Orca recipient');
  }
  const identity = receiptOrcaIdentity(receipt);
  return {
    identity,
    standalone,
    unproven: !chat && !standalone,
    explicitlySelected: sameAgentTarget(receiptTargetKey(receipt), selection?.key) &&
      (!isNativeOrca(selection?.key) || selection?.orcaWorktree === receipt.orcaWorktree) &&
      Boolean(identity && selection?.identity && !('projectId' in selection.identity) && sameOrcaIdentity(identity, selection.identity)),
  };
}
