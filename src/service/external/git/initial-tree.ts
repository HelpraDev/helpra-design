import { DesignError } from '../../../contracts/design-error.js';
import { regularGitFile, type GitTreeEntry, type RemoteRef } from './remote-ref.js';
import { projectGitBytes } from './source-manifest.js';

export function assertGitDirectoryPath(tree: ReadonlyMap<string, GitTreeEntry>, subdir: string) {
  if (!subdir) return;
  const parts = subdir.split('/');
  if (parts.some((_, index) => tree.has(parts.slice(0, index + 1).join('/')))) throw occupied();
}

export function assertVacantGitFiles(tree: ReadonlyMap<string, GitTreeEntry>, paths: Iterable<string>) {
  const identity = (file: string) => file.normalize('NFC').toLowerCase();
  const files = new Set(Array.from(paths, identity));
  const original = new Set(Array.from(tree.keys(), identity));
  for (const file of original) {
    const parts = file.split('/');
    if (parts.some((_, index) => files.has(parts.slice(0, index + 1).join('/')))) throw occupied();
  }
  for (const file of files) {
    const parts = file.split('/');
    if (parts.slice(0, -1).some((_, index) => original.has(parts.slice(0, index + 1).join('/')))) throw occupied();
  }
}

export async function verifyExistingSeedFile(remote: RemoteRef, entry: GitTreeEntry, bytes: Uint8Array) {
  if (!regularGitFile(entry) || !Buffer.from(bytes).equals(projectGitBytes(await remote.blob(entry), 'plain'))) throw occupied();
}

function occupied() {
  return new DesignError('git_source_paths', 'The files at the Git destination already exist.');
}
