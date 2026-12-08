import type { RevisionRecord } from '../contracts/project.js';
import { readSnapshotManifest } from './revisions.js';

// Compare inventories: filesystem notifications can arrive after a revision already includes their bytes.
// Adding a path can change import resolution, so a membership change requires fresh dependency discovery.
export async function verifiedSourceChange(root: string, previous: RevisionRecord | string, next: RevisionRecord | string) {
  if (!previous) return undefined;
  const inventory = (revision: RevisionRecord | string) => typeof revision === 'string' ? readSnapshotManifest(root, revision) : revision;
  try {
    const [before, after] = await Promise.all([inventory(previous), inventory(next)]);
    if (before.files.length !== after.files.length) return undefined;
    const hashes = new Map(before.files.map(file => [file.path, file.hash]));
    if (after.files.some(file => !hashes.has(file.path))) return undefined;
    return { verifiedPreviousRevision: before.contentRevision,
      changedPaths: after.files.filter(file => hashes.get(file.path) !== file.hash).map(file => file.path) };
  } catch {
    // This hint is optional. A normal context/render read still performs its own verification.
    return undefined;
  }
}
