import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ScopedAgentTargets } from '../../../contracts/agent-delivery.js';
import type { AgentTarget, SessionIde } from '../../../contracts/agent-providers.js';
import { keyOfTarget, sameAgentTarget } from '../../../shared/agent-dispatch.js';
import { activeIde, activeIdeProviders, ideProvider, preferredIdeTarget } from '../../../shared/ide-selection.js';
import { inTransaction } from '../auth-store.js';
import { selectionSchema, type BridgeAction, type BridgeDiscovery, type BridgeProject, type BridgeSelection, type SavedBridgeTarget } from './protocol.js';

export function bridgeHash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function publicTarget({ advertisement, ownerId, installId, deviceLabel }: SavedBridgeTarget): AgentTarget {
  return { ...advertisement.target, instanceId: 'bridge-' + bridgeHash([ownerId, installId, advertisement.target.instanceId]),
    transport: 'personal-bridge', environment: { label: deviceLabel, locality: 'remote' } };
}

export function selectionIdentity(target: SavedBridgeTarget) {
  return bridgeHash([target.credentialRef, target.installId, target.advertisement.identity]);
}

export function bridgeTargetSelection(targets: SavedBridgeTarget[], selected: BridgeSelection | null, sessionIde?: SessionIde, discoveries: readonly BridgeDiscovery[] = []) {
  const rows = targets.map(row => ({ row, target: publicTarget(row) }));
  const destination = selected?.destination;
  const available = rows.filter(({ row, target }) => target.selectable &&
    (!sameAgentTarget(target, destination?.key) || selectionIdentity(row) === destination?.identity));
  const incomplete = new Set<AgentTarget['providerId']>(discoveries.filter(row => row.state === 'discovery_failed').map(row => row.providerId));
  const live = available.find(({ target }) => sameAgentTarget(target, destination?.key));
  const explicitIde = sessionIde && sessionIde !== 'auto' ? sessionIde : undefined;
  const preferred = destination ? explicitIde : activeIde(activeIdeProviders(available.map(({ target }) => target)), explicitIde);
  const keepSelected = !explicitIde || destination && ideProvider(destination.key) === explicitIde;
  const chosen = keepSelected ? live : preferredIdeTarget(available, preferred);
  const single = sessionIde === 'auto' && !destination && available.length === 1 ? available[0] : undefined;
  const candidate = chosen ?? single;
  const complete = explicitIde ? !incomplete.has(explicitIde) && !incomplete.has(candidate?.target.providerId ?? explicitIde) : !incomplete.size;
  const active = candidate && (candidate === live || complete) ? candidate : undefined;
  return { published: rows.map(({ target }) => target), active };
}

export function scopedTargets(targets: SavedBridgeTarget[], selected: BridgeSelection | null, sessionIde?: SessionIde, discoveries: readonly BridgeDiscovery[] = []): ScopedAgentTargets {
  const { published, active } = bridgeTargetSelection(targets, selected, sessionIde, discoveries);
  const destination = selected?.destination;
  const label = active?.target.label ?? selected?.label;
  return {
    schemaVersion: 2, providers: (['orca', 't3code'] as const).flatMap<ScopedAgentTargets['providers'][number]>(providerId => {
      const states = discoveries.filter(row => row.providerId === providerId).map(row => row.state);
      if (states.includes('discovery_failed')) return [{ providerId, state: 'discovery_failed', runtimeDetected: true }];
      if (published.some(target => target.providerId === providerId)) return [{ providerId, state: 'ready' }];
      return states.includes('no_threads') ? [{ providerId, state: 'no_threads', runtimeDetected: true }] : [];
    }),
    targets: published, selectedTarget: active ? keyOfTarget(active.target) : destination?.key ?? null,
    ...(label ? { selectedLabel: label } : {}),
    selectionState: active ? sameAgentTarget(active.target, destination?.key) ? 'selected' : 'default'
      : destination ? 'stale' : 'none',
    selectionVersion: selected?.version ?? 0, requested: selected?.requested ?? true,
  };
}

export function readSelection(db: DatabaseSync, input: BridgeAction<'selection'> | BridgeAction<'select'>) {
  const row = db.prepare(`SELECT selection_json AS value FROM target_selections
    WHERE owner_id = ? AND ui_session = ? AND project_key = ? AND wc_id = ?`)
    .get(input.ownerId, input.tabKey, input.projectKey, input.workingCopyId);
  return row ? selectionSchema.parse(JSON.parse(String(row.value))) : null;
}

export function saveSelection(db: DatabaseSync, input: BridgeAction<'select'>) {
  return inTransaction(db, () => {
    const { ownerId, tabKey, projectKey, workingCopyId, expectedVersion, value, now } = input;
    if ((readSelection(db, input)?.version ?? 0) !== expectedVersion || value.version !== expectedVersion + 1) return false;
    db.prepare(`INSERT INTO target_selections (owner_id, ui_session, project_key, wc_id, version, selection_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner_id, ui_session, project_key, wc_id) DO UPDATE SET
        version = excluded.version, selection_json = excluded.selection_json, updated_at = excluded.updated_at`)
      .run(ownerId, tabKey, projectKey, workingCopyId, value.version, JSON.stringify(value), now);
    return true;
  });
}

export function matchesTarget(db: DatabaseSync, ownerId: string, project: BridgeProject, destination: SavedBridgeTarget, now: number) {
  const { installId, advertisement, credentialRef } = destination;
  const { target, identity } = advertisement;
  return Boolean(db.prepare(`
    SELECT 1 FROM bridge_targets t JOIN bridge_sessions s USING (owner_id, install_id)
    JOIN bridge_installations i USING (owner_id, install_id)
    WHERE t.owner_id = ? AND t.install_id = ? AND t.provider = ? AND t.instance = ? AND t.target_ref = ?
      AND (t.project_scope = '' OR (t.project_key = ? AND t.wc_id = ?)) AND t.identity_digest = ? AND t.generation = s.generation
      AND s.lease_expires > ? AND i.credential_ref = ?
  `).get(ownerId, installId, target.providerId, target.instanceId, target.targetRef, project.projectKey, project.workingCopyId,
    identity, now, credentialRef));
}
