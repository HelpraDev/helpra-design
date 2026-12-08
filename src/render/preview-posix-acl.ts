import { constants } from 'node:os';
import koffi from 'koffi';

const errno = constants.errno;
const linuxPosixAttributes = ['system.posix_acl_access', 'system.posix_acl_default'];

export function verifyLinuxAcl(fd: number, length: (fd: number, name: string) => number, lastError: () => number): void {
 for (const name of linuxPosixAttributes) {
  if (length(fd, name) >= 0) throw new Error('Quarantine directory has a POSIX ACL');
  if (![errno.ENODATA, errno.ENOTSUP, errno.EOPNOTSUPP].includes(lastError())) {
   throw new Error('Could not verify quarantine POSIX ACL');
  }
 }
}

interface DarwinAcl {
 read(fd: number): unknown;
 firstEntry(acl: unknown): number;
 free(acl: unknown): number;
 lastError(): number;
}

export function verifyDarwinAcl(fd: number, acl: DarwinAcl): void {
 const handle = acl.read(fd);
 if (handle === null) {
  if (acl.lastError() === errno.ENOENT) return;
  throw new Error('Could not read quarantine extended ACL');
 }
 let result: number, error: number, freed: number;
 try {
  result = acl.firstEntry(handle);
  error = acl.lastError();
 } finally { freed = acl.free(handle); }
 if (freed !== 0) throw new Error('Could not release quarantine ACL');
 if (result === 0) throw new Error('Quarantine directory has an extended ACL');
 // Darwin libc reports EINVAL for ACL_FIRST_ENTRY on an empty ACL.
 if (result !== -1 || error !== errno.EINVAL) throw new Error('Could not verify quarantine extended ACL');
}

export function posixAclVerifier(lib: ReturnType<typeof koffi.load>, linux: boolean): (fd: number) => void {
 if (linux) {
  const get = lib.func('fgetxattr', 'intptr_t', ['int', 'str', 'void *', 'size_t']);
  return fd => verifyLinuxAcl(fd, (descriptor, name) => Number(get(descriptor, name, null, 0)), koffi.errno);
 }
 const read = lib.func('acl_get_fd_np', 'void *', ['int', 'int']);
 const first = lib.func('acl_get_entry', 'int', ['void *', 'int', 'void *']);
 const free = lib.func('acl_free', 'int', ['void *']);
 const extendedAcl = 0x100;
 return fd => verifyDarwinAcl(fd, {
  read: descriptor => read(descriptor, extendedAcl),
  firstEntry: handle => first(handle, 0, Buffer.alloc(koffi.sizeof('void *'))),
  free, lastError: koffi.errno,
 });
}
