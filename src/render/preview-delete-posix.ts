import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { getSystemErrorName } from 'node:util';
import koffi from 'koffi';
import type { EntryIdentity } from './preview-cache-fs.js';
import { linuxLinkLease } from './preview-linux-link-lease.js';
import { posixAclVerifier } from './preview-posix-acl.js';
import { verifyDarwinFilesystem, verifyLinuxFilesystem } from './preview-posix-filesystem.js';
import type { NativeDeletionAction, PreviewDeleteRequest } from './preview-delete-backend.js';

const linux = process.platform === 'linux';
const directoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const atRemoveDirectory = linux ? 0x200 : 0x80;
const linuxPathOnly = 0o10000000;

function match(fd: number, expected: EntryIdentity, directory: boolean) {
 const stat = fstatSync(fd, { bigint: true });
 if (String(stat.dev) !== expected.dev || String(stat.ino) !== expected.ino ||
     (directory ? !stat.isDirectory() : !stat.isFile() || String(stat.ctimeNs) !== expected.changed)) {
  throw new Error('opened entry identity changed');
 }
 return stat;
}

export function darwinStatfsSymbol(arch: string): string {
 if (arch === 'x64') return 'fstatfs$INODE64';
 if (arch === 'arm64') return 'fstatfs';
 throw new Error('Unsupported Darwin statfs ABI');
}

export function darwinFilesystemId(info: Buffer): string {
 // XNU statfs64 places its two-word fsid after two 32-bit sizes and five 64-bit counters.
 if (info.length < 56) throw new Error('Incomplete Darwin statfs');
 return info.subarray(48, 56).toString('hex');
}

export function posixDeletion() {
 if (!linux && process.platform !== 'darwin') throw new Error('POSIX quarantine has no supported native backend on this platform');
 const libc = koffi.load(linux ? null : '/usr/lib/libSystem.B.dylib');
 const openat = libc.func('openat', 'int', ['int', 'str', 'int']);
 const unlinkat = libc.func('unlinkat', 'int', ['int', 'str', 'int']);
 const fstatfs = libc.func(linux ? 'fstatfs' : darwinStatfsSymbol(process.arch), 'int', ['int', 'void *']);
 const wordSize = koffi.sizeof('long');
 const withLease = linux && linuxLinkLease(libc);
 const verifyAcl = posixAclVerifier(libc, linux);
 const checked = (result: number): number => {
  if (result >= 0) return result;
  const code = getSystemErrorName(-koffi.errno());
  throw Object.assign(new Error('descriptor-relative filesystem operation failed'), { code });
 };
 const filesystem = (fd: number): Buffer => {
  const info = Buffer.alloc(4096);
  checked(fstatfs(fd, info));
  return info;
 };
 const volume = (fd: number): string => {
  if (linux) {
   const mount = /^mnt_id:\s*(\d+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1];
   if (!mount) throw new Error('Linux mount identity is unavailable');
   return mount;
  }
  return darwinFilesystemId(filesystem(fd));
 };
 const parentFd = (job: PreviewDeleteRequest, caller: number): number => {
  if (linux) {
   if (job.descriptor === undefined) throw new Error('Linux parent descriptor is unavailable');
   return openSync(`/proc/${caller}/fd/${job.descriptor}`, directoryFlags & ~constants.O_NOFOLLOW);
  }
  const names = job.parent.split(path.sep).slice(1);
  let fd = openSync(path.sep, directoryFlags);
  try {
   for (const name of names) {
    const previous = fd;
    fd = checked(openat(previous, name, directoryFlags));
    closeSync(previous);
   }
   return fd;
  } catch (error) { closeSync(fd); throw error; }
 };
 return (job: PreviewDeleteRequest, caller: number, action: NativeDeletionAction): string | undefined => {
  const parent = parentFd(job, caller);
  try {
   if (linux && readlinkSync('/proc/self/fd/' + parent) !== job.parent) throw new Error('parent moved');
   const device = match(parent, job.parentIdentity, true).dev;
   const mount = volume(parent);
   if (linux && mount !== job.mount) throw new Error('parent mount changed');
   const flags = linux && action !== 'private' ? linuxPathOnly | constants.O_NOFOLLOW :
    job.directory ? directoryFlags : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
   const child = checked(openat(parent, job.name, flags));
   try {
    const before = match(child, job.expected, job.directory);
    if (before.dev !== device || volume(child) !== mount) throw new Error('child mount changed');
    if (action === 'private') {
     const stat = fstatSync(child);
     if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o700) {
      throw new Error('Preview quarantine must be owned by the service user with mode 0700');
     }
     if (linux) verifyLinuxFilesystem(filesystem(child), wordSize);
     else verifyDarwinFilesystem(filesystem(child));
     verifyAcl(child);
    }
    if (before.isFile() && before.nlink > 1n && (action === 'remove' || job.controlledLinks !== undefined)) {
     if (Number(before.nlink) !== job.controlledLinks) throw new Error('unverified hard links');
     if (!withLease) throw new Error('Shared preview file requires an inode change witness');
     return withLease(child, job.expected.changed, () => {
      if (action !== 'remove') return;
      checked(unlinkat(parent, job.name, 0));
      const after = fstatSync(child, { bigint: true });
      if (after.nlink !== before.nlink - 1n || after.mode !== before.mode || after.uid !== before.uid ||
          after.gid !== before.gid || after.size !== before.size || after.atimeNs !== before.atimeNs || after.mtimeNs !== before.mtimeNs) {
       throw new Error('Shared preview file changed during unlink');
      }
      return String(after.ctimeNs);
     });
    }
    if (action === 'remove') checked(unlinkat(parent, job.name, job.directory ? atRemoveDirectory : 0));
   } finally { closeSync(child); }
  } finally { closeSync(parent); }
 };
}
