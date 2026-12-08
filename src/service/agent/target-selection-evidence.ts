import type { AgentTargetKey } from '../../contracts/agent-providers.js';
import { sameAgentTarget } from '../../shared/agent-dispatch.js';
import { sameOrcaBotChat } from './orca-recipient.js';
import type { TargetIdentity } from './provider-contract.js';
import type { TargetPreferences } from './target-preferences.js';

export type Remembered = NonNullable<TargetPreferences['selected']>;
export type RememberedTarget = Remembered & { preference?: Remembered; conflict?: true };

function matchesOrcaAlias(alias: AgentTargetKey | undefined, key: AgentTargetKey | undefined): boolean {
  return alias?.providerId === 'orca' && alias.instanceId === 'orca' && key?.providerId === 'orca' &&
    key.instanceId.startsWith('worktree-') && alias.targetRef === key.targetRef;
}

export function matchesRememberedKey(saved: AgentTargetKey | undefined, requested: AgentTargetKey): boolean {
  return sameAgentTarget(saved, requested) || matchesOrcaAlias(saved, requested) || matchesOrcaAlias(requested, saved);
}

export function canonicalRememberedKey(key: AgentTargetKey, remembered?: Remembered): AgentTargetKey {
  return remembered && matchesOrcaAlias(key, remembered.key) ? remembered.key : key;
}

export function targetMatches(previous: TargetIdentity | undefined, current: TargetIdentity | undefined): boolean {
  if (!previous) return true;
  if (!current) return false;
  if ('orcaBotChat' in previous) return 'orcaBotChat' in current && sameOrcaBotChat(previous.orcaBotChat, current.orcaBotChat);
  if ('orcaStandalone' in previous) return 'orcaStandalone' in current && previous.orcaStandalone === current.orcaStandalone;
  return 'projectId' in current && previous.createdAt === current.createdAt && previous.projectId === current.projectId;
}

function worktree(target: Remembered): string | undefined {
  return target.orcaWorktree ?? (target.key.instanceId.startsWith('worktree-') ? target.key.instanceId : undefined);
}

export function mergeOrcaEvidence(preference: Remembered | undefined, observations: readonly (Remembered | undefined)[]): RememberedTarget | undefined {
  let combined: RememberedTarget | undefined = preference && { ...preference, preference };
  for (const observed of observations) {
    if (!observed) continue;
    if (!combined) {
      combined = observed;
      continue;
    }
    const pinnedScope = worktree(combined);
    const observedScope = worktree(observed);
    const conflict = combined.conflict || pinnedScope && observedScope && pinnedScope !== observedScope ||
      combined.identity && observed.identity && !targetMatches(combined.identity, observed.identity);
    const proof = observed.identity;
    // An observation of a standalone pane cannot establish the intended bot for an identity-less preference.
    const identity = combined.identity ?? (proof && (!preference || 'orcaBotChat' in proof) ? proof : undefined);
    combined = {
      ...combined, identity, conflict: conflict ? true : undefined,
      key: canonicalRememberedKey(combined.key, observed), orcaWorktree: combined.orcaWorktree ?? observed.orcaWorktree,
    };
  }
  return combined;
}
