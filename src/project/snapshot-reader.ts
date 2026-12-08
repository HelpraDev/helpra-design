import { DesignError } from '../contracts/common.js';
import type { RevisionRecord, SnapshotRecord } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotReader, SnapshotReadRecord } from '../contracts/project-read.types.js';
import type { FileCache } from './file-cache.js';
import { hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, verifyProjectFileDigest } from './paths.js';
import { historyPrefix } from './revisions.js';
import { liveTopologyConflict } from './live-topology-inventory.js';
import { verifiedSourceWindow } from './source-window.js';

const MAX_CACHED_MEMBER_BYTES = 256 * 1024;
const MAX_READER_CACHE_BYTES = 16 * 1024 * 1024;

export function createSnapshotReader(
 root: string,
 snapshot: SnapshotRecord | (RevisionRecord & { available: false }),
 budget?: ProjectReadBudget,
 designSystemRoot?: string,
 fileCache?: FileCache,
 { signal, liveConflicts }: { signal?: AbortSignal | undefined; liveConflicts?: boolean | undefined } = {},
): SnapshotReader {
 budget?.nodes(snapshot.files.length + snapshot.coverage.warnings.length);
 const record: SnapshotReadRecord = Object.freeze({
  ...snapshot,
  files: Object.freeze(snapshot.files.map((file) => Object.freeze({ ...file }))),
  coverage: Object.freeze({ ...snapshot.coverage, warnings: Object.freeze(snapshot.coverage.warnings.map((warning) => Object.freeze({ ...warning }))) }),
 });
 const members = new Map(record.files.map((file) => [file.path, file]));
 const changedMember = (path: string, message: string) => !record.available && liveConflicts
  ? liveTopologyConflict(path)
  : new DesignError('snapshot_unavailable', message, { path });
 let cachedBytes = 0;
 const verified = new Map<string, Promise<Uint8Array>>();
 const useFileCache = Boolean(fileCache && !budget);
 const memberFor = (relative: string) => {
  const file = members.get(relative);
  if (!file || isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'File is outside revision source inputs', { path: relative });
  const memberPath = record.available ? `${historyPrefix(record.contentRevision)}/files/${relative}` : relative;
  return { file, memberPath };
 };
 const readMember = async (relative: string): Promise<Uint8Array> => {
  const { file, memberPath } = memberFor(relative);
  // The same size and digest checks bind live members to the frozen inventory.
  const memo = useFileCache && fileCache && file.size <= MAX_CACHED_MEMBER_BYTES
   ? {
    cache: fileCache,
    key: `snap-bytes:${file.hash}:${file.size}`,
    weight: (buf: Buffer) => buf.byteLength,
    verify: (raw: Buffer) => {
     if (hashBytes(raw) !== file.hash || raw.length !== file.size) {
      throw changedMember(relative, 'Revision member changed during read');
     }
    },
   }
   : undefined;
  let bytes: Uint8Array;
  try {
   bytes = await readProjectBytes(root, memberPath, record.available, file.size, budget, record.available ? undefined : designSystemRoot, memo, signal, !record.available && liveConflicts);
  } catch (error) {
   signal?.throwIfAborted();
   if (isMissing(error) || error instanceof DesignError && error.code === 'snapshot_unavailable') {
    throw changedMember(relative, error instanceof Error ? error.message : 'Revision member is no longer readable');
   }
   if (error instanceof DesignError) throw error;
   throw new DesignError('snapshot_unavailable', 'Revision member is no longer readable', { path: relative });
  }
  if (!memo && (hashBytes(bytes) !== file.hash || bytes.length !== file.size)) {
   throw changedMember(relative, 'Revision member changed during read');
  }
  return bytes;
 };
 const readBytes = async (relative: string): Promise<Uint8Array> => {
  signal?.throwIfAborted();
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
  signal?.throwIfAborted();
  budget?.check();
  return new Uint8Array(bytes);
 };
 const readDescriptor = useFileCache && fileCache
  ? async <T>(relative: string, cacheTag: string, parse: (content: string) => T): Promise<T> => {
   const file = members.get(relative);
   if (!file || isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'File is outside revision source inputs', { path: relative });
   // Verify the member on disk via readBytes (stat-verified in FileCache) before reusing parsed content.
   const bytes = await readBytes(relative);
   const key = `snap-desc:${cacheTag}:${file.hash}:${file.size}`;
   const cached = fileCache.readParsed<T>(key);
   if (cached) return cached.value;
   const parsed = parse(Buffer.from(bytes).toString('utf8'));
   fileCache.writeParsed(key, parsed);
   return parsed;
  }
  : undefined;
 return {
  record,
  members: Object.freeze({ get: (relative: string) => members.get(relative), has: (relative: string) => members.has(relative) }),
  readBytes,
  verifyFile(relative) {
   const { file, memberPath } = memberFor(relative);
   return verifyProjectFileDigest(root, memberPath, file, {
    internal: record.available, designSystemRoot: record.available ? undefined : designSystemRoot, budget, signal,
   });
  },
  readWindow(relative, offset, length, text) {
   const { file, memberPath } = memberFor(relative);
   return verifiedSourceWindow(file.size, offset, length, text, consume => verifyProjectFileDigest(root, memberPath, file, {
    internal: record.available, designSystemRoot: record.available ? undefined : designSystemRoot, budget, signal,
   }, consume));
  },
  ...(readDescriptor ? { readDescriptor } : {}),
  async readFile(relative) {
   const bytes = await readBytes(relative);
   return { path: relative, content: Buffer.from(bytes).toString('utf8'), hash: members.get(relative)?.hash ?? hashBytes(bytes) };
  },
 };
}
