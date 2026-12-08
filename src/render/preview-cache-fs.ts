import { PreviewDeletionUnavailable, type AnchoredRemoval, type PreviewDeleteRequest } from './preview-delete-backend.js';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readFile, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { sameFilesystemPath } from '../project/paths.js';

export class UnsafePreviewTree extends Error {}
export type EntryIdentity = { dev: string; ino: string; changed: string; windows?: string };

export const entryStat = (filename: string) => lstat(filename, { bigint: true });

export function identity(stat: BigIntStats): EntryIdentity {
 return { dev: String(stat.dev), ino: String(stat.ino), changed: String(stat.ctimeNs) };
}

export function sameEntry(expected: EntryIdentity, actual: EntryIdentity): boolean {
 return expected.dev === actual.dev && expected.ino === actual.ino;
}

export interface VerifiedDirectory {
 target: string;
 address: string;
 stat: EntryIdentity;
 mount: string;
 openChild(target: string, expected?: EntryIdentity): Promise<VerifiedDirectory>;
 verify(): Promise<void>;
 childRequest(name: string, expected: EntryIdentity, directory: boolean): PreviewDeleteRequest;
 removeChild(name: string, expected: EntryIdentity, directory: boolean, signal?: AbortSignal): Promise<void>;
 close(): Promise<void>;
}

async function mountId(handle: FileHandle): Promise<string> {
 const mount = /^mnt_id:\s*(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8'))?.[1];
 if (!mount) throw new UnsafePreviewTree('Cannot verify Linux mount identity');
 return mount;
}

// A file bind mount can share dev/ino with a real hard link without contributing
// to nlink. Only credit the observed directory entry on the parent's mount.
export async function isLocalLinkName(parent: VerifiedDirectory, name: string, expected: EntryIdentity): Promise<boolean> {
 if (process.platform !== 'linux') return true;
 const handle = await open(path.join(parent.address, name), 0o10000000 | constants.O_NOFOLLOW);
 try {
  const entry = await handle.stat({ bigint: true });
  return entry.isFile() && sameEntry(expected, identity(entry)) && String(entry.ctimeNs) === expected.changed &&
   await mountId(handle) === parent.mount;
 } finally { await handle.close(); }
}

export function directoryStrategy(platform = process.platform, readMount = mountId, remove?: AnchoredRemoval) {
 return async function openDirectory(target: string, parent?: VerifiedDirectory, expected?: EntryIdentity): Promise<VerifiedDirectory> {
  if (!path.isAbsolute(target) || parent && !sameFilesystemPath(path.dirname(target), parent.target)) {
   throw new UnsafePreviewTree('Directory escapes its verified parent');
  }
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
   throw new UnsafePreviewTree('No verified preview cache traversal for this platform');
  }
  const filename = parent ? path.join(parent.address, path.basename(target)) : target;
  const first = await entryStat(filename);
  const stat = identity(first);
  if (!first.isDirectory() || first.isSymbolicLink() || first.ino === 0n ||
   (expected && !sameEntry(expected, stat)) || (parent && parent.stat.dev !== stat.dev)) {
   throw new UnsafePreviewTree('Directory identity or volume changed');
  }
  const handle = platform === 'linux' ? await open(filename, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
  const address = handle ? `/proc/self/fd/${handle.fd}` : filename;
  const close = () => handle?.close() ?? Promise.resolve();
  try {
   const mount = handle ? await readMount(handle) : stat.dev;
   if (parent && parent.mount !== mount) throw new UnsafePreviewTree('Directory mount changed');
   const verify = async () => {
    const current = await entryStat(target);
    const opened = handle && identity(await handle.stat({ bigint: true }));
    if (!current.isDirectory() || current.isSymbolicLink() || !sameEntry(stat, identity(current)) ||
     opened && !sameEntry(stat, opened) || !sameFilesystemPath(await realpath(address), target)) {
     throw new UnsafePreviewTree('Directory changed or moved outside its verified parent');
    }
   };
   await verify();
   const childRequest: VerifiedDirectory['childRequest'] = (name, expected, directory) =>
    ({ parent: target, parentIdentity: stat, mount, descriptor: handle?.fd, name, expected, directory });
   const removeChild: VerifiedDirectory['removeChild'] = async (name, expected, directory, signal) => {
    signal?.throwIfAborted();
    if (!remove) throw new PreviewDeletionUnavailable();
    await verify();
    const child = await entryStat(path.join(address, name));
    const current = identity(child);
    if (!sameEntry(current, expected) || child.isSymbolicLink() ||
     (directory ? !child.isDirectory() : !child.isFile() || current.changed !== expected.changed)) {
      throw new UnsafePreviewTree('Quarantined member identity changed');
    }
    await remove(childRequest(name, expected, directory), signal);
   };
   const directory: VerifiedDirectory = { target, address, stat, mount, verify, close, childRequest, removeChild,
    openChild: (child, expected) => openDirectory(child, directory, expected) };
   return directory;
  } catch (error) { await close(); throw error; }
 };
}
