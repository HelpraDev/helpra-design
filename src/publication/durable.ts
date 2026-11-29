import { readdir } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { PublicationReceipt } from '../contracts/publication.types.js';
import { isMissing } from '../project/paths.js';
import { readSnapshot } from '../project/revisions.js';
import { membersDigest, treeDigest, treeMembers } from './digests.js';

/** Full, read-only audit of every saved snapshot and current durable overlay. */
export async function auditPublicationDurable(root: string): Promise<Pick<PublicationReceipt, 'history' | 'durable'>> {
 let names: string[];
 try { names = await readdir(`${root}/.system/history`); } catch (error) { if (!isMissing(error)) throw error; names = []; }
 for (const name of names) {
  if (!/^[a-f0-9]{64}$/.test(name)) throw new DesignError('snapshot_unavailable', 'Unexpected immutable history member');
  await readSnapshot(root, `sha256:${name}`);
 }
 const history = await treeMembers(root, '.system/history');
 return {
  history: { snapshots: names.length, files: history.length, digest: membersDigest(history) },
  durable: { reviewDigest: await treeDigest(root, '.system/review'), localDigest: await treeDigest(root, '.system/local'), exportsDigest: await treeDigest(root, 'exports') },
 };
}
