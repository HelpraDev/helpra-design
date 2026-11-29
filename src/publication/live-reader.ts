import { DesignError } from '../contracts/common.js';
import type { RevisionRecord } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { hashBytes, readProjectBytes } from '../project/paths.js';
/** Read-only candidate adapter. Does not create history or a workspace. */
export function liveRevisionReader(root: string, revision: RevisionRecord, designSystemRoot?: string): SnapshotReader {
 const members = new Map(revision.files.map(file => [file.path, file]));
 const readBytes = async (path: string): Promise<Uint8Array> => {
  const file = members.get(path);
  if (!file) throw new DesignError('forbidden_path', 'Candidate member is outside declared source');
  const bytes = await readProjectBytes(root, path, false, undefined, undefined, designSystemRoot);
  if (file.hash !== hashBytes(bytes) || file.size !== bytes.length) throw new DesignError('source_conflict', 'Candidate changed during validation');
  return bytes;
 };
 return { record: { ...revision, available: true }, members, readBytes, async readFile(path) { const bytes = await readBytes(path); return { path, content: Buffer.from(bytes).toString('utf8'), hash: hashBytes(bytes) }; } };
}
