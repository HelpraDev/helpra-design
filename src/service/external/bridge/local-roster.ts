import { bridgeTargetLimit, type Advertisement, type BridgeDiscovery, type BridgeProject } from './protocol.js';

function discoveryKey(project: BridgeProject, providerId: string) {
  return JSON.stringify([project.projectKey, project.workingCopyId, providerId]);
}

export function boundedBridgeRoster(targets: readonly Advertisement[], discoveries: readonly BridgeDiscovery[]) {
  const groups = new Map<string, { project: BridgeProject; providerId: BridgeDiscovery['providerId']; targets: Advertisement[] }>();
  const states = new Map(discoveries.map(state => [discoveryKey(state.project, state.providerId), state]));
  for (const advertisement of targets) {
    const { project, target: { providerId } } = advertisement;
    if (!project || (providerId !== 'orca' && providerId !== 't3code')) continue;
    const key = discoveryKey(project, providerId);
    let group = groups.get(key);
    if (!group) {
      group = { project, providerId, targets: [] };
      groups.set(key, group);
    }
    group.targets.push(advertisement);
  }

  const retained: Advertisement[] = [];
  let pending = [...groups.values()];
  let offset = 0;
  // Give each scope a slot before allocating more slots to a large roster.
  while (pending.length && retained.length < bridgeTargetLimit) {
    for (const group of pending) {
      const target = group.targets[offset];
      if (!target || retained.length === bridgeTargetLimit) break;
      retained.push(target);
    }
    offset++;
    pending = pending.filter(group => group.targets.length > offset);
  }
  const visible = new Set(retained);
  for (const [key, group] of groups) {
    if (group.targets.some(target => !visible.has(target))) {
      states.set(key, { project: group.project, providerId: group.providerId, state: 'discovery_failed' });
    }
  }
  const incomplete = [...states.values()].filter(state => state.state === 'discovery_failed');
  const complete = [...states.values()].filter(state => state.state !== 'discovery_failed');
  return {
    targets: retained,
    discoveries: [...incomplete, ...complete].slice(0, bridgeTargetLimit),
    // If even the omission markers exceed the wire budget, suppress defaults for unreported scopes.
    ...(incomplete.length > bridgeTargetLimit ? { discoveryOverflow: true as const } : {}),
  };
}
