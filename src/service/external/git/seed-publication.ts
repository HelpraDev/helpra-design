import { DesignError } from '../../../contracts/design-error.js';
import { readPrivateFile, writePrivateFile } from '../private-storage.js';
import { publicationPending } from '../integrations/protocol.js';
import { GitPushRefused } from './push-result.js';
import type { RemoteRef } from './remote-ref.js';

const maxPackBytes = 40 * 1024 * 1024;

export async function saveSeedObjects(filename: string, remote: RemoteRef, oid: string, parent: string | null) {
  const { stdout } = await remote.git.bytes(['pack-objects', '--stdout', '--revs', '--compression=1'], {
    input: [oid, ...(parent ? ['^' + parent] : []), ''].join('\n'), buffer: maxPackBytes,
  });
  await writePrivateFile(filename, stdout.toString('base64'));
}

class SeedLeaseExpired extends DesignError {}

export function isAbandonedSeed(error: unknown): boolean { return error instanceof GitPushRefused || error instanceof SeedLeaseExpired; }

export function seedLeaseConflict() {
  return new SeedLeaseExpired('git_baseline_conflict', 'The inspected Git ref changed before publication.');
}

export type SeedDecision = { action: 'reconcile' } | { action: 'abandon'; expectedHead: string | null; leavePublishedSeed?: true };

export async function confirmSeed(ref: Pick<RemoteRef, 'checkHead'>, oid: string, expectedOid: string | null,
  isAncestor: (head: string) => Promise<boolean>) {
  const head = await ref.checkHead();
  return { head, accepted: head === oid || Boolean(head && head !== expectedOid && await isAncestor(head)) };
}

export async function resolveSeedDecision(ref: Pick<RemoteRef, 'checkHead'>, oid: string, expectedOid: string | null,
  isAncestor: (head: string) => Promise<boolean>, decision: SeedDecision, legacyStandalone = false): Promise<'accepted' | 'abandoned'> {
  const result = await confirmSeed(ref, oid, expectedOid, isAncestor);
  if (decision.action === 'reconcile') {
    if (!result.accepted) throw publicationPending();
    return 'accepted';
  }
  if (result.head !== decision.expectedHead) throw seedLeaseConflict();
  if (decision.leavePublishedSeed ? !legacyStandalone : result.accepted) throw publicationPending();
  return 'abandoned';
}

export async function resumeSeedPublication(ref: RemoteRef, filename: string, oid: string, expectedOid: string | null,
  isAncestor: (head: string) => Promise<boolean>, phase: 'prepared' | 'push_started', markStarted: () => Promise<void>) {
  const { head, accepted } = await confirmSeed(ref, oid, expectedOid, isAncestor);
  if (accepted) return;
  if (phase === 'push_started') throw publicationPending();
  if (head !== expectedOid) throw seedLeaseConflict();
  const saved = await readPrivateFile(filename, Math.ceil(maxPackBytes / 3) * 4);
  if (!saved) throw publicationPending();
  if (expectedOid) await ref.fetchSnapshot(expectedOid);
  await ref.git.text(['index-pack', '--stdin'], { input: Buffer.from(saved, 'base64') });
  await publishPreparedSeed(ref, oid, expectedOid, markStarted);
}

export async function publishPreparedSeed(ref: RemoteRef, oid: string, parent: string | null, markStarted: () => Promise<void>) {
  try { await ref.push(oid, parent, markStarted); }
  catch (error) {
    if (error instanceof GitPushRefused && error.code === 'git_non_fast_forward_conflict') throw new GitPushRefused('git_baseline_conflict', 'The inspected Git ref changed before publication.');
    if (error instanceof DesignError && error.code === 'git_non_fast_forward_conflict') {
      throw new DesignError('git_baseline_conflict', 'The Git branch changed during UI library initialization.');
    }
    throw error;
  }
}
