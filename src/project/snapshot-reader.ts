import { DesignError } from '../contracts/common.js';
import type { RevisionRecord, SnapshotRecord } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotReader, SnapshotReadRecord } from '../contracts/project-read.types.js';
import { hashBytes, isForbiddenSourcePath, readProjectBytes } from './paths.js';
import { historyPrefix } from './revisions.js';

const MAX_CACHED_MEMBER_BYTES = 256 * 1024;
const MAX_READER_CACHE_BYTES = 16 * 1024 * 1024;

export function createSnapshotReader(root: string, snapshot: SnapshotRecord | (RevisionRecord & { available: false }), budget?: ProjectReadBudget, designSystemRoot?: string): SnapshotReader {
 budget?.nodes(snapshot.files.length + snapshot.coverage.warnings.length);
 const record: SnapshotReadRecord = Object.freeze({
  ...snapshot,
  files: Object.freeze(snapshot.files.map((file) => Object.freeze({ ...file }))),
  coverage: Object.freeze({ ...snapshot.coverage, warnings: Object.freeze(snapshot.coverage.warnings.map((warning) => Object.freeze({ ...warning }))) }),
 });
 const members = new Map(record.files.map((file) => [file.path, file]));
 let cachedBytes = 0;
 const verified = new Map<string, Promise<Uint8Array>>();
 const readMember = async (relative: string): Promise<Uint8Array> => {
  const file = members.get(relative);
  if (!file || isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'File is outside revision source inputs', { path: relative });
  let bytes: Uint8Array;
  // The same size and digest checks bind live members to the frozen inventory.
  const memberPath = record.available ? `${historyPrefix(record.contentRevision)}/files/${relative}` : relative;
  try { bytes = await readProjectBytes(root, memberPath, record.available, file.size, budget, record.available ? undefined : designSystemRoot); }
  catch (error) {
   if (error instanceof DesignError) throw new DesignError(error.code, error.message, { path: relative });
   throw new DesignError('snapshot_unavailable', 'Revision member is no longer readable', { path: relative });
  }
  if (hashBytes(bytes) !== file.hash || bytes.length !== file.size) throw new DesignError('snapshot_unavailable', 'Revision member changed during read', { path: relative });
  return bytes;
 };
 const readBytes = async (relative: string): Promise<Uint8Array> => {
  let pending = verified.get(relative);
  if (pending) {
   const member = members.get(relative);
   if (member) budget?.file(member.size);
  } else {
   pending = readMember(relative);
   const size = members.get(relative)?.size;
   if (size !== undefined && size <= MAX_CACHED_MEMBER_BYTES && cachedBytes + size <= MAX_READER_CACHE_BYTES) {
    cachedBytes += size;
    verified.set(relative, pending);
    void pending.catch(() => {
     verified.delete(relative);
     cachedBytes -= size;
    });
   }
  }
  // Consumers cannot mutate the operation's verified copy.
  const bytes = await pending;
  budget?.check();
  return new Uint8Array(bytes);
 };
 return {
  record, members: Object.freeze({ get: (relative: string) => members.get(relative), has: (relative: string) => members.has(relative) }), readBytes,
  async readFile(relative) {
   const bytes = await readBytes(relative);
   return { path: relative, content: Buffer.from(bytes).toString('utf8'), hash: members.get(relative)?.hash ?? hashBytes(bytes) };
  },
 };
}
