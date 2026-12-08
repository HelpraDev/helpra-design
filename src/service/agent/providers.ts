import type { AgentProviderId, AgentTargetKey } from '../../contracts/agent-providers.js';
import { agentTargetIdentity } from '../../shared/agent-dispatch.js';
import { AgentProviderError, type AgentConnector, type ProviderTargets, type TargetDiscoveryContext, type TargetIdentity } from './provider-contract.js';

export class ProviderRegistry {
  private readonly connectors = new Map<AgentProviderId, AgentConnector>();

  constructor(connectors: readonly AgentConnector[]) {
    for (const connector of connectors) {
      if (this.connectors.has(connector.providerId)) throw new Error('Duplicate agent delivery provider');
      this.connectors.set(connector.providerId, connector);
    }
  }

  async listTargets(context: TargetDiscoveryContext): Promise<ProviderTargets[]> {
    const seen = new Set<string>();
    const groups = await Promise.all(Array.from(this.connectors, async ([providerId, connector]): Promise<ProviderTargets> => {
      try {
        const group = await connector.listTargets(context);
        if (group.provider.providerId !== providerId || group.targets.some(({ target }) => target.providerId !== providerId)) {
          throw new AgentProviderError('protocol_mismatch');
        }
        return group;
      } catch {
        return { provider: { providerId, state: 'discovery_failed' }, targets: [] };
      }
    }));
    return groups.map(group => ({ ...group, targets: group.targets.filter(({ target }) => {
      const id = agentTargetIdentity(target);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }) }));
  }

  async resolveTarget(key: AgentTargetKey, context: TargetDiscoveryContext, identity?: TargetIdentity) {
    const connector = this.connectors.get(key.providerId);
    if (!connector) throw new AgentProviderError('target_unavailable', 'none');
    const resolved = await connector.resolveTarget(key, context, identity);
    if (agentTargetIdentity(resolved.target) !== agentTargetIdentity(key)) throw new AgentProviderError('target_changed', 'none');
    return resolved;
  }

  close(): void { for (const connector of this.connectors.values()) connector.close?.(); }
}
