import { lstat, readdir } from 'node:fs/promises';
import { z } from 'zod';
import { DesignError, revisionSchema } from '../contracts/common.js';
import { hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, readProjectFile, resolveProjectPath } from '../project/paths.js';
import { historyPrefix, readSnapshotManifest } from '../project/revisions.js';
import { rollbackCheckpointMarker } from '../project/snapshot-retention.js';
import type { ExportInventoryMember, HistoryInventory } from './inventory.types.js';

const limit = 60000;
const markerSchema = z.strictObject({ contentRevision: revisionSchema });

/** Inventory every complete snapshot; pending construction is not committed history. */
export async function inventoryHistory(root: string, revision: string, checkDeadline: () => void = () => {}): Promise<HistoryInventory> {
 checkDeadline();
 const current = await readSnapshotManifest(root, revision);
 const result: ExportInventoryMember[] = current.files.map(file => ({ path: `project/${file.path}`, source: 'project', relative: `${historyPrefix(revision)}/files/${file.path}`, size: file.size, sha256: file.hash }));
 const directory = await resolveProjectPath(root, '.system/history', { internal: true });
 const entries = await readdir(directory, { withFileTypes: true });
 const revisions: string[] = [];
 for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
  checkDeadline();
  if (entry.name.startsWith('pending-') && entry.isDirectory()) continue;
  if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) throw new DesignError('snapshot_unavailable', 'Saved history contains an unexpected member');
  const contentRevision = `sha256:${entry.name}`, prefix = historyPrefix(contentRevision);
  const snapshot = await readSnapshotManifest(root, contentRevision);
  const manifest = await readProjectBytes(root, `${prefix}/manifest.json`, true);
  const manifestRelative = `${prefix}/manifest.json`;
  result.push({ path: `project/${manifestRelative}`, source: 'project', relative: manifestRelative, size: manifest.length, sha256: hashBytes(manifest) });
  const markerRelative = `${prefix}/${rollbackCheckpointMarker}`;
  const marker = await readProjectFile(root, markerRelative, { internal: true, maxBytes: 1024 }, bytes => bytes)
   .catch(error => { if (!isMissing(error)) throw error; });
  if (marker) {
   try {
    if (markerSchema.parse(JSON.parse(marker.toString('utf8'))).contentRevision !== contentRevision) throw new Error('Wrong revision');
   } catch { throw new DesignError('snapshot_unavailable', 'Rollback checkpoint identity differs from its snapshot'); }
   result.push({ path: `project/${markerRelative}`, source: 'project', relative: markerRelative, size: marker.length, sha256: hashBytes(marker) });
  }
  const expected = new Map(snapshot.files.map(file => [file.path, file]));
  const found = new Set<string>();
  const visit = async (relative: string): Promise<void> => {
   checkDeadline();
   const full = `${prefix}/files${relative ? `/${relative}` : ''}`;
   const filename = await resolveProjectPath(root, full, { internal: true });
   const info = await lstat(filename);
   if (info.isDirectory()) {
    for (const child of await readdir(filename)) await visit(relative ? `${relative}/${child}` : child);
    return;
   }
   if (!info.isFile() || info.nlink !== 1 || !relative || isForbiddenSourcePath(relative)) throw new DesignError('snapshot_unavailable', 'Saved history has an unsafe member');
   const file = expected.get(relative);
   if (!file || file.size !== info.size || found.has(relative)) throw new DesignError('snapshot_unavailable', 'Saved history differs from its manifest');
   found.add(relative);
   result.push({ path: `project/${full}`, source: 'project', relative: full, size: file.size, sha256: file.hash });
   if (result.length > limit) throw new DesignError('export_too_large', 'Export contains too many files');
  };
  await visit('');
  if (found.size !== expected.size) throw new DesignError('snapshot_unavailable', 'Saved history is incomplete');
  revisions.push(contentRevision);
 }
 if (!revisions.includes(revision)) throw new DesignError('snapshot_unavailable', 'Selected snapshot is not present in history');
 return { revisions, members: result };
}
