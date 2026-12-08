import { expect, it } from 'vitest';
import { ProviderRegistry } from '../../src/service/agent/providers.js';
import type { AgentConnector, TargetDiscoveryContext, DiscoveredTarget } from '../../src/service/agent/provider-contract.js';
import type { AgentTargetKey } from '../../src/contracts/agent-providers.js';

const scope: TargetDiscoveryContext = { session: 'fixture', root: '.', workingCopyId: 'copy', origin: 'http://localhost:4000', userAgent: '', hostEnabled: false };
const orca = { providerId: 'orca', instanceId: 'orca', targetRef: 'term_fixture' } as const;
function agent(key: AgentTargetKey): DiscoveredTarget {
  return { target: {
    ...key, label: 'Agent', transport: 'local-cli', project: { label: 'Project', match: 'exact' },
    environment: { label: 'Host', locality: 'same-host' }, selectable: true, state: 'ready',
    capabilities: { mode: 'push', imageModes: [], idempotentDispatch: false, receiptLookup: false },
  } };
}
const local: AgentConnector = {
  providerId: 'orca',
  async listTargets() { return { provider: { providerId: 'orca', state: 'ready' }, targets: [agent(orca), agent(orca)] }; },
  async resolveTarget(key) { return { ...agent(key), payloadHost: 'local-cli', prepare: async () => ({ send: async () => ({ status: 'accepted' }) }) }; },
};

it('isolates a provider probe failure and deduplicates only identical addresses', async () => {
  const registry = new ProviderRegistry([local, {
    ...local, providerId: 't3code', async listTargets() { throw new Error('Fixture stderr'); },
  }]);
  expect(await registry.listTargets(scope)).toEqual([
    { provider: { providerId: 'orca', state: 'ready' }, targets: [agent(orca)] },
    { provider: { providerId: 't3code', state: 'discovery_failed' }, targets: [] },
  ]);
  await expect(registry.resolveTarget({ ...orca, providerId: 'openclaw' }, scope)).rejects.toMatchObject({ code: 'target_unavailable', retry: 'none' });
  expect((await registry.resolveTarget(orca, scope)).target.targetRef).toBe(orca.targetRef);
  expect(() => new ProviderRegistry([local, local])).toThrow('Duplicate');
});

it('rejects a mismatching instance or provider rather than dispatching through a different transport', async () => {
  const registry = new ProviderRegistry([{
    ...local, async resolveTarget(key, context) {
      return local.resolveTarget({ ...key, instanceId: 'other-instance' }, context);
    },
  }]);
  await expect(registry.resolveTarget(orca, scope)).rejects.toMatchObject({ code: 'target_changed' });
});
