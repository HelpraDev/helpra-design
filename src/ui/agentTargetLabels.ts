import { t3ThreadIdFromRef, type AgentTarget } from '../contracts/agent-providers.js';
import { agentTargetIdentity } from '../shared/agent-dispatch.js';
import { providerLabel } from './agentDeliveryCopy.js';

function agentTargetContext(target: AgentTarget, compact: boolean): string {
  const chat = t3ThreadIdFromRef(target.targetRef) ?? target.targetRef.replace(/^orca_session_id:/, '');
  return [...new Set([target.project.label, target.environment.label, target.branch, compact ? chat.slice(-8) : chat].filter(Boolean))].join(' · ');
}

type Presentation = { name: string; tooltip: string; installation?: string };

export function connectionTargetPresentation(target: AgentTarget, label?: Presentation): Presentation {
  const source = providerLabel(target.providerId, target.instanceId);
  const chatless = target.capabilities.mode !== 'push' || target.label === source;
  const provider = chatless ? '' : source + ' · ';
  return {
    name: provider + (label?.installation ? target.label : label?.name ?? target.label),
    tooltip: provider + (label?.tooltip ?? target.label),
    installation: label?.installation,
  };
}

function installationLabel(id: string, instances: ReadonlySet<string>) {
  const short = id.replace(/^bridge-/, '').slice(-8);
  return [...instances].some(other => other !== id && other.endsWith(short)) ? id : short;
}

export function agentTargetLabels(targets: readonly AgentTarget[]): ReadonlyMap<string, Presentation> {
  const counts = new Map<string, number>();
  const instances = new Map<string, Set<string>>();
  const rows = targets.map(target => {
    const compact = agentTargetContext(target, true);
    const key = JSON.stringify([target.label, compact]);
    counts.set(target.label, (counts.get(target.label) ?? 0) + 1);
    const group = instances.get(key) ?? new Set<string>();
    group.add(target.instanceId);
    instances.set(key, group);
    return { target, compact, group };
  });

  return new Map(rows.map(({ target, compact, group }) => {
    const installation = group.size > 1 ? installationLabel(target.instanceId, group) : undefined;
    const context = counts.get(target.label) === 1 ? undefined : installation ?? compact;
    const name = context ? target.label + ' · ' + context : target.label;
    const tooltip = [target.label, agentTargetContext(target, false), installation].filter(Boolean).join(' · ');
    return [agentTargetIdentity(target), { name, tooltip, installation }];
  }));
}
