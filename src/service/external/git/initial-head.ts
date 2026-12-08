import { absentGitBranch } from '../../../contracts/external-integrations.js';
import { remoteConflict, type GitTreeEntry, type RemoteRef } from './remote-ref.js';

function inDestination(file: string, subdir: string) {
  return !subdir || file === subdir || file.startsWith(subdir + '/') || subdir.startsWith(file + '/');
}

function sameDestination(before: ReadonlyMap<string, GitTreeEntry>, after: ReadonlyMap<string, GitTreeEntry>, subdir: string) {
  for (const [file, entry] of before) {
    if (!inDestination(file, subdir)) continue;
    const next = after.get(file);
    if (entry.oid !== next?.oid || entry.mode !== next.mode) return false;
  }
  for (const file of after.keys()) {
    if (inDestination(file, subdir) && !before.has(file)) return false;
  }
  return true;
}

export async function acceptInitialHead(remote: RemoteRef, base: string, head: string | null, subdir: string) {
  if (head === base) return base;
  if (head === null && base === absentGitBranch) {
    if (!await remote.isEmptyRepository()) throw remoteConflict();
    return base;
  }
  if (!head || base !== absentGitBranch && !await remote.contains(head, base)) throw remoteConflict();
  // An unborn branch has an empty source tree, including every ancestor of the destination.
  const beforeTree = base === absentGitBranch ? new Map<string, GitTreeEntry>() : remote.tree(base);
  const [before, after] = await Promise.all([beforeTree, remote.tree(head)]);
  if (!sameDestination(before, after, subdir)) throw remoteConflict();
  return head;
}
