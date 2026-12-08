import type { AgentTarget, AgentTargetKey } from '../../contracts/agent-providers.js';
import type { ActiveAgentTarget } from '../../contracts/agent-targets.js';
import { orcaWorktreeInstance } from './orca-editor-tabs.js';
import type { DiscoveredTarget } from './provider-contract.js';

export function legacyKey(targetId: string, targetRef: string, targetName?: string): AgentTargetKey {
  return {
    providerId: targetId === 'webhook' ? 'webhook' : targetId === 'host-bridge' ? 'host' : 'orca',
    instanceId: targetId === 'host-bridge' ? targetName === 'Orca' ? 'orca-host' : 'desktop-host' : targetId,
    targetRef: targetRef || 'unavailable',
  };
}

export function legacyTarget(key: AgentTargetKey, name: string, projectLabel?: string): DiscoveredTarget {
  const host = key.providerId === 'host';
  const webhook = key.providerId === 'webhook';
  const bridge = key.instanceId.startsWith('orca-') && !host;
  const transport: AgentTarget['transport'] = host ? 'host-bridge' : webhook ? 'webhook' : bridge ? 'orca-bridge' : 'local-cli';
  return {
    target: {
      ...key, label: name || key.providerId, transport, state: 'ready', selectable: true,
      project: { label: projectLabel || 'Helpra Design', match: 'unknown' },
      environment: { label: host ? 'Desktop' : webhook ? 'Webhook' : 'Orca', locality: bridge || webhook ? 'remote' : 'same-host' },
      capabilities: { mode: 'push', imageModes: host ? ['native-png'] : webhook ? ['mcp-resource'] : ['local-path'],
        idempotentDispatch: webhook || bridge, receiptLookup: false },
    },
  };
}

export function activeOrcaTarget(item: ActiveAgentTarget, state: AgentTarget['state'] = 'ready', scope?: { worktreeId: string; workingCopyId?: string; label: string }): DiscoveredTarget {
  const { currentAgent } = item;
  const discovered = legacyTarget(legacyKey(item.ideId, currentAgent.targetRef), currentAgent.agentName, currentAgent.workspaceLabel);
  return { ...discovered, target: { ...discovered.target, state,
    ...(scope?.workingCopyId ? { instanceId: orcaWorktreeInstance(scope.worktreeId, scope.workingCopyId), label: scope.label } : {}) } };
}
