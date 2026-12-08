import path from 'node:path';
import type { GitSeedResolution } from '../../../contracts/external-integrations.js';
import type { GitIntegrations } from './git-service.js';
import type { GitRemote } from '../git/remote-ref.js';
import { resolveSeedDecision, resumeSeedPublication } from '../git/seed-publication.js';
import { isDeepStrictEqual } from 'node:util';
import { hashBytes, entryStat } from '../../../project/paths.js';
import { requireSystemReservation } from '../../../project/design-system-reservations.js';
import type { ExternalStore } from '../store.js';
import { checkSeedProfile, pinSeed } from '../git/seed-reservation.js';
import { integrationConflict, publicationPending } from './protocol.js';
import type { GitImportStage, ImportJournal } from './import-journal.js';

type SystemReceipt = Extract<ImportJournal, { kind: 'system' }>;

export async function pinImportPublication(store: ExternalStore, stage: GitImportStage, publication: NonNullable<SystemReceipt['publication']>) {
  if (!publication.originProfile || !publication.destinationProfile) {
    // Older pending receipts can only reconcile the SHA. They lack the
    // immutable profile identities needed to authorize another push.
    if (publication.phase === 'prepared') throw publicationPending();
    return;
  }
  const { destination, destinationProfile, originProfile, system, uiOid, library } = publication;
  if (originProfile.id !== system.binding.profileId || originProfile.version !== system.profileVersion ||
    destinationProfile.id !== destination.profileId || (publication.uiProfileVersion !== undefined && destinationProfile.version !== publication.uiProfileVersion)) {
    throw integrationConflict();
  }
  const sameProfile = originProfile.id === destinationProfile.id;
  if (sameProfile && !isDeepStrictEqual(originProfile, destinationProfile)) throw integrationConflict();
  await pinSeed(store, { key: stage.id, profiles: sameProfile ? [originProfile] : [originProfile, destinationProfile],
    destination, oid: uiOid, sameRepo: library.kind === 'in_same_repo' });
}

export async function markImportPublicationStarted(stage: GitImportStage) {
  const record = await stage.record();
  if (record?.kind !== 'system' || record.publication?.phase !== 'prepared') throw publicationPending();
  await stage.prepare({ ...record, publication: { ...record.publication, phase: 'push_started' } });
}

export async function checkImportReservedRoot(store: ExternalStore, root: string, stage: GitImportStage, receipt: SystemReceipt) {
  await requireSystemReservation(root, receipt.systemId, stage.id);
  const target = await stage.target(receipt);
  if (!await store.integration({ action: 'checkSystemReservation', systemId: receipt.systemId, owner: stage.id, destination: hashBytes(target) })) {
    throw integrationConflict();
  }
  const staged = await entryStat(stage.candidate);
  if (staged && await entryStat(target)) throw integrationConflict();
  const current = staged ? stage.candidate : target;
  if (receipt.publication?.rootIdentity && await stage.identity(current) !== receipt.publication.rootIdentity) throw integrationConflict();
}

export async function verifyImportPublication(ports: {
  store: ExternalStore; git: GitIntegrations; remote: GitRemote; root: string; authorize(): Promise<void>;
}, stage: GitImportStage, receipt: SystemReceipt, decision?: GitSeedResolution) {
  const { store, git, remote, root, authorize } = ports;
  const publication = receipt.publication;
  if (!publication) throw publicationPending();
  const { destination, uiOid, expectedOid, system } = publication;
  const origin = decision?.action === 'abandon' ? undefined : publication.originProfile
    ? await checkSeedProfile(git, publication.originProfile) : await git.profile(system.binding.profileId, system.profileVersion);
  const profile = publication.destinationProfile ? await checkSeedProfile(git, publication.destinationProfile)
    : await git.profile(destination.profileId, publication.uiProfileVersion ?? system.profileVersion);
  const signal = AbortSignal.timeout(30_000);
  await authorize();
  await checkImportReservedRoot(store, root, stage, receipt);
  await pinImportPublication(store, stage, publication);
  if (origin) await git.verifyReadableDestination(origin, system.binding, signal);
  if (!origin || origin.id !== profile.id || system.binding.repositoryId !== destination.repositoryId ||
    system.binding.repositoryPath !== destination.repositoryPath) await git.verifyReadableDestination(profile, destination, signal);
  const outcome = await remote.useSource(profile, destination, uiOid, signal, async ref => {
    const ancestor = (head: string) => git.isAncestor(profile, destination, uiOid, head, signal);
    if (decision) return resolveSeedDecision(ref, uiOid, expectedOid, ancestor, decision);
    const maySend = publication.phase === 'prepared' && origin?.version === publication.originProfile?.version &&
      profile.version === publication.destinationProfile?.version;
    await resumeSeedPublication(ref, path.join(stage.directory, 'seed.pack'), uiOid, expectedOid,
      ancestor, maySend ? 'prepared' : 'push_started', async () => {
        await authorize();
        await markImportPublicationStarted(stage);
      });
    return 'accepted' as const;
  });
  return { origin, profile, outcome };
}
