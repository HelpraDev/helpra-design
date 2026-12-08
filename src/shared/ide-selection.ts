import { ideProviderIdSchema, type AgentTarget, type AgentTargetKey, type IdeProviderId } from '../contracts/agent-providers.js';
import { sameAgentTarget } from './agent-dispatch.js';

export function ideProvider(target: AgentTargetKey): IdeProviderId | undefined {
  if (target.providerId === 'webhook') return undefined;
  if (target.providerId === 'host' && target.instanceId === 'orca-host') return 'orca';
  return target.providerId;
}

export function activeIdeProviders(targets: readonly AgentTarget[]): IdeProviderId[] {
  const available = new Set(targets.filter(target => target.selectable).map(ideProvider));
  return ideProviderIdSchema.options.filter(provider => available.has(provider));
}

export function activeIde(available: readonly IdeProviderId[], preferred?: IdeProviderId, fallback?: IdeProviderId): IdeProviderId | undefined {
  if (preferred && available.includes(preferred)) return preferred;
  if (fallback && available.includes(fallback)) return fallback;
  return available[0];
}

export function preferredIdeTarget<T extends { target: AgentTarget }>(
  rows: readonly T[], provider: IdeProviderId | undefined, current?: AgentTargetKey | null,
): T | undefined {
  if (!provider) return undefined;
  const choices = rows.filter(({ target }) => target.selectable && ideProvider(target) === provider);
  return choices.find(({ target }) => sameAgentTarget(target, current)) ??
    (choices.length === 1 ? choices[0] : undefined);
}
