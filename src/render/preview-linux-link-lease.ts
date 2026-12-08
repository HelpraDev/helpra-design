import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import koffi from 'koffi';
import { linuxAttributeWitness } from './preview-linux-attributes.js';

const setLease = 1024, getLease = 1025, readLease = 0;

/** Linux leases block conflicting opens/truncates. Metadata can still be changed
 * by name, so compare extended attributes (including ACLs) and filesystem inode flags too. */
export function linuxLinkLease(lib: ReturnType<typeof koffi.load>) {
 const witness = linuxAttributeWitness(lib);
 const fcntl = lib.func('fcntl', 'int', ['int', 'int', '...']);
 const list = lib.func('flistxattr', 'intptr_t', ['int', 'void *', 'size_t']);
 const get = lib.func('fgetxattr', 'intptr_t', ['int', 'void *', 'void *', 'size_t']);
 const ioctl = lib.func('ioctl', 'int', ['int', 'unsigned long', '...']);
 // FS_IOC_GETFLAGS = _IOR('f', 1, long). PowerPC and MIPS use three direction bits.
 const direction = /^(ppc|mips)/.test(process.arch) ? 0x40000000 : 0x80000000;
 const getFlags = direction + koffi.sizeof('long') * 65536 + 0x6601;
 const buffer = (length: number) => {
  if (length < 0 || length > 65536) throw new Error('Could not verify shared preview attributes');
  return Buffer.alloc(length);
 };
 const attributes = (fd: number): Buffer => {
  const flags = Buffer.alloc(koffi.sizeof('long'));
  if (ioctl(fd, getFlags, 'void *', flags) !== 0) throw new Error('Could not verify shared preview flags');
  const names = buffer(Number(list(fd, null, 0)));
  if (!names.length) return flags;
  const parts = [flags];
  if (Number(list(fd, names, names.length)) !== names.length) throw new Error('Shared preview attributes changed');
  parts.push(names);
  let offset = 0, total = 0;
  while (offset < names.length) {
   const end = names.indexOf(0, offset);
   if (end <= offset) throw new Error('Invalid shared preview attribute name');
   const name = names.subarray(offset, end + 1);
   const value = buffer(Number(get(fd, name, null, 0)));
   total += value.length;
   if (total > 65536 || Number(get(fd, name, value, value.length)) !== value.length) throw new Error('Could not verify shared preview attributes');
   const length = Buffer.alloc(4);
   length.writeUInt32LE(value.length);
   parts.push(length, value);
   offset = end + 1;
  }
  return Buffer.concat(parts);
 };
 return (pathFd: number, expected: string, work: () => string | undefined) => {
  // Reopen the verified regular inode, never an unverified name or device.
  const fd = openSync('/proc/self/fd/' + pathFd, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOATIME);
  try {
   if (fstatSync(fd).uid !== process.geteuid?.() || fcntl(fd, setLease, 'int', readLease) !== 0) {
    throw new Error('Cannot acquire a read lease on a shared preview file');
   }
   return witness(fd, () => {
    const before = attributes(fd);
    if (fcntl(fd, getLease) !== readLease || String(fstatSync(fd, { bigint: true }).ctimeNs) !== expected) {
     throw new Error('Shared preview file changed before unlink');
    }
    const changed = work();
    if (!attributes(fd).equals(before) || fcntl(fd, getLease) !== readLease ||
        String(fstatSync(fd, { bigint: true }).ctimeNs) !== (changed ?? expected)) {
     throw new Error('Shared preview file changed under the read lease');
    }
    return changed;
   });
  } finally { closeSync(fd); } // Closing this open file description releases its lease.
 };
}
