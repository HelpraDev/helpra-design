import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../../../contracts/design-error.js';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import { loadProject } from '../../../project/format.js';
import { atomicProjectWrite, hashBytes } from '../../../project/paths.js';
import { sourcePaths } from '../../../project/revisions.js';
import { gitBlobOid } from './commit-object.js';
import { normalizeImportedProjectTree } from './import-baseline.js';
import type { SyncBinding } from './protocol.js';
import { regularGitFile, remoteConflict, type RemoteRef } from './remote-ref.js';
import { isOwnedGitPath } from './source-manifest.js';

export async function verifyPinnedProjectInventory(remote: RemoteRef, binding: SyncBinding, local: SnapshotReader,
  ownedFiles: readonly { path: string; hash: string }[], directory: string, systemRoot: string) {
  const { expectedRemoteOid: oid, subdir, importBaseline } = binding;
  const tree = normalizeImportedProjectTree(await remote.projectInventory(oid, subdir));
  const expected = new Map(ownedFiles.map(file => [file.path, file.hash]));
  for (const file of expected.keys()) if (!tree.has(file)) throw remoteConflict();

  // Reuse verified working-copy bytes and materialize the remaining Git paths
  // as placeholders. The normal scanner then detects missing owned files,
  // including files admitted through source roots and static dependencies.
  const candidate = path.join(directory, 'pinned');
  await mkdir(candidate, { mode: 0o700 });
  let size = 0;
  const folded = new Set<string>();
  for (const [file, entry] of tree) {
    if (!isOwnedGitPath(file, true)) continue;
    const key = file.normalize('NFC').toLowerCase();
    if (!regularGitFile(entry) || folded.has(key)) throw remoteConflict();
    folded.add(key);
    const localHash = expected.get(file);
    const bytes = localHash ? await local.readBytes(file) : Buffer.alloc(0);
    size += bytes.length;
    if (size > 256 * 1024 * 1024) throw remoteConflict();
    if (localHash && gitBlobOid(bytes, entry.oid.length) !== entry.oid) {
      const normalized = importBaseline.find(pair => pair.path === file && pair.localHash === localHash);
      if (!normalized) throw remoteConflict();
      const upstream = await remote.projectMetadata(oid, subdir, normalized.path);
      if (!upstream || hashBytes(upstream) !== normalized.remoteHash || gitBlobOid(upstream, entry.oid.length) !== entry.oid) {
        throw remoteConflict();
      }
    }
    await atomicProjectWrite(candidate, file, bytes);
  }
  try {
    const loaded = await loadProject(candidate, undefined, systemRoot);
    const paths = (await sourcePaths(candidate, loaded.manifest, undefined, undefined, systemRoot, { loaded }))
      .filter(file => isOwnedGitPath(file, true));
    if (paths.length !== expected.size || paths.some(file => !expected.has(file))) throw remoteConflict();
  } catch (error) {
    if (error instanceof DesignError) throw remoteConflict();
    throw error;
  }
}
