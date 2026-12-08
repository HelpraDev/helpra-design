import { DesignError } from '../../../contracts/design-error.js';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { hashBytes } from '../../../project/paths.js';
import type { ImportBaseline } from './import-baseline.js';
import type { SyncBinding } from './protocol.js';
import { remoteConflict, type RemoteRef } from './remote-ref.js';
import { descriptorKinds, gitBaselineHash, gitSourceMembers, ownedGitDigest } from './source-manifest.js';
import { verifyPinnedProjectInventory } from './project-pinned-inventory.js';

async function ownedSourceMatches(current: SnapshotReader, baseline: SnapshotReader, imported: ImportBaseline): Promise<boolean> {
  const [next, before] = await Promise.all([readSnapshotTopology(current), readSnapshotTopology(baseline)]);
  const files = gitSourceMembers(current, next);
  if (files.length !== gitSourceMembers(baseline, before).length) return false;
  const kinds = descriptorKinds(next);
  for (const file of files) {
    const old = baseline.members.get(file.path);
    if (!old) return false;
    if (old.hash === file.hash || imported.some(entry =>
      entry.path === file.path && entry.remoteHash === old.hash && entry.localHash === file.hash)) continue;
    const kind = kinds.get(file.path) ?? 'plain';
    if (kind === 'plain' || gitBaselineHash(await current.readBytes(file.path), kind) !==
      gitBaselineHash(await baseline.readBytes(file.path), kind)) return false;
  }
  return true;
}

export async function verifyIncomingProjectSource({
  workspace, workingCopyId, binding, local, remote, directory, designSystemRoot,
}: {
  workspace: ProjectWorkspace; workingCopyId: string; binding: SyncBinding; local: SnapshotReader;
  remote: RemoteRef; directory: string; designSystemRoot?: string;
}): Promise<void> {
  const { syncedRevision: revision, syncedOwnedDigest, importBaseline: imported } = binding;
  if (!revision) throw remoteConflict();
  if (local.record.contentRevision === revision) return;
  if (syncedOwnedDigest && await ownedGitDigest(local) === syncedOwnedDigest) return;
  const saved = await workspace.openCanonicalSnapshot(workingCopyId, revision, { requireSaved: true }).catch(error => {
    if (error instanceof DesignError && error.code === 'snapshot_unavailable') return undefined;
    throw error;
  });
  if (saved && await ownedSourceMatches(local, saved, imported)) return;
  if (syncedOwnedDigest || saved) throw remoteConflict();
  // Older imports may record the raw Git inventory without a local snapshot.
  // Only replace the exact known normalization pairs when proving that digest.
  const rawInventory = local.record.files.map(({ path, hash }) => ({
    path, hash: imported.find(entry => entry.path === path && entry.localHash === hash)?.remoteHash ?? hash,
  }));
  if (hashBytes(JSON.stringify(rawInventory)) === revision) return;
  const topology = await readSnapshotTopology(local);
  if (!designSystemRoot || !topology.manifest.designSystemRef) throw remoteConflict();
  await verifyPinnedProjectInventory(remote, binding, local, gitSourceMembers(local, topology), directory, designSystemRoot);
}
