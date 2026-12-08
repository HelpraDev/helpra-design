import type { AgentTargetKey } from '../../contracts/agent-providers.js';
import { keyOfTarget } from '../../shared/agent-dispatch.js';
import { isNativeOrca } from './orca-recipient.js';
import type { DiscoveredTarget } from './provider-contract.js';
import { matchesRememberedKey, type Remembered } from './target-selection-evidence.js';

const maxWorkingCopies = 64;
const maxRecipientsPerCopy = 24;

type Observations = { current: Remembered; byRecipient: Map<string, Remembered> };

function retain<K, V>(entries: Map<K, V>, key: K, value: V, limit: number) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > limit) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
}

export class OrcaDefaultObservations {
  private readonly copies = new Map<string, Observations>();

  record(session: string, workingCopyId: string, observed: DiscoveredTarget) {
    const copyKey = JSON.stringify([session, workingCopyId]);
    const key = keyOfTarget(observed.target);
    const recipient = JSON.stringify([key.instanceId, key.targetRef]);
    const byRecipient = this.copies.get(copyKey)?.byRecipient ?? new Map<string, Remembered>();
    // A refresh must not replace the first observed identity at the same recipient key.
    const current = byRecipient.get(recipient) ?? { key, label: observed.target.label, identity: observed.identity };
    retain(byRecipient, recipient, current, maxRecipientsPerCopy);
    retain(this.copies, copyKey, { current, byRecipient }, maxWorkingCopies);
  }

  current(session: string, workingCopyId: string): Remembered | undefined {
    return this.copies.get(JSON.stringify([session, workingCopyId]))?.current;
  }

  matching(session: string, workingCopyId: string, key: AgentTargetKey): Remembered[] {
    const observations = this.copies.get(JSON.stringify([session, workingCopyId]));
    if (!observations) return [];
    const matches: Remembered[] = [];
    for (const observed of observations.byRecipient.values()) {
      if (matchesRememberedKey(observed.key, key)) matches.push(observed);
      else if (isNativeOrca(key) && observed.key.targetRef === key.targetRef && observed.key.instanceId.startsWith('worktree-')) {
        matches.push({ ...observed, key, orcaWorktree: observed.key.instanceId });
      }
    }
    return matches;
  }
}
