import { constants, endianness } from 'node:os';
import koffi from 'koffi';
import { expect, it, vi } from 'vitest';
import { darwinFilesystemId, darwinStatfsSymbol } from '../../src/render/preview-delete-posix.js';
import { verifyDarwinAcl, verifyLinuxAcl } from '../../src/render/preview-posix-acl.js';
import { verifyDarwinFilesystem, verifyLinuxFilesystem } from "../../src/render/preview-posix-filesystem.js";

const { errno } = constants;

it('rejects Linux access and default ACLs and allows absent or unsupported xattrs', () => {
 for (const absent of [errno.ENODATA, errno.ENOTSUP, errno.EOPNOTSUPP]) {
  const read = vi.fn(() => -1);
  expect(() => verifyLinuxAcl(12, read, () => absent)).not.toThrow();
  expect(read.mock.calls).toEqual([[12, 'system.posix_acl_access'], [12, 'system.posix_acl_default']]);
 }
 for (const kind of ['access', 'default']) {
  expect(() => verifyLinuxAcl(12, (_, name) => name.endsWith(kind) ? 0 : -1, () => errno.ENODATA)).toThrow('POSIX ACL');
 }
 expect(() => verifyLinuxAcl(12, () => -1, () => errno.EIO)).toThrow('Could not verify');
});

it('distinguishes a missing or empty Darwin ACL from an entry or an unexpected error', () => {
 const free = vi.fn(() => 0);
 const noAcl = { read: () => null, firstEntry: () => -1, free, lastError: () => errno.ENOENT };
 expect(() => verifyDarwinAcl(7, noAcl)).not.toThrow();
 expect(() => verifyDarwinAcl(7, { ...noAcl, lastError: () => errno.EACCES })).toThrow('Could not read');
 expect(free).not.toHaveBeenCalled();
 const handle = {};
 const empty = { ...noAcl, read: () => handle, lastError: () => errno.EINVAL };
 expect(() => verifyDarwinAcl(7, empty)).not.toThrow();
 expect(() => verifyDarwinAcl(7, { ...empty, firstEntry: () => 0 })).toThrow('extended ACL');
 expect(() => verifyDarwinAcl(7, { ...empty, lastError: () => errno.EIO })).toThrow('Could not verify');
 expect(free.mock.calls).toEqual([[handle], [handle], [handle]]);
});

it('selects the exact Darwin statfs64 symbol and fsid offset', () => {
 expect(darwinStatfsSymbol('x64')).toBe('fstatfs$INODE64');
 expect(darwinStatfsSymbol('arm64')).toBe('fstatfs');
 expect(() => darwinStatfsSymbol('ia32')).toThrow('Unsupported Darwin statfs ABI');
 const result = Buffer.alloc(4096, 0xff);
 Buffer.from('0123456789abcdef', 'hex').copy(result, 48);
 expect(darwinFilesystemId(result)).toBe('0123456789abcdef');
 expect(() => darwinFilesystemId(result.subarray(0, 54))).toThrow('Incomplete Darwin statfs');
});

it.skipIf(process.platform === 'win32')('passes the dollar-qualified symbol to real Koffi lookup without C parsing', () => {
 const libc = koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : null);
 const symbol = process.platform === 'darwin' ? darwinStatfsSymbol(process.arch) : 'fstatfs$INODE64';
 const bind = () => libc.func(symbol, 'int', ['int', 'void *']);
 if (process.platform === 'darwin') expect(typeof bind()).toBe('function');
 else expect(bind).toThrow(/Cannot find function.*fstatfs\$INODE64/);
});

it('verifies local Linux filesystem magic before accepting an unsupported ACL xattr', () => {
 const verify = (magic: number, width: number) => {
  const info = Buffer.alloc(4096);
  if (endianness() === 'LE') info.writeUInt32LE(magic);
  else info.writeUInt32BE(magic, width - 4);
  verifyLinuxFilesystem(info, width);
  verifyLinuxAcl(12, () => -1, () => errno.EOPNOTSUPP);
 };
 for (const local of [0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x2fc12fc1, 0xf2f52010, 0xca451a4e]) {
  expect(() => verify(local, 4)).not.toThrow();
  expect(() => verify(local, 8)).not.toThrow();
 }
 for (const foreign of [0xff534d42, 0xfe534d42, 0x6969, 0x65735546, 0x01021997, 0x4d44, 0x5346544e, 0x794c7630, 0x12345678]) {
  expect(() => verify(foreign, 8)).toThrow('local POSIX filesystem');
 }
});

it('requires the Darwin statfs64 type and local mount flag before checking extended ACLs', () => {
 const verify = (fsType: string, flags = 0x1000) => {
  const info = Buffer.alloc(4096);
  info.writeUInt32LE(flags, 64);
  info.write(fsType, 72);
  verifyDarwinFilesystem(info);
  verifyDarwinAcl(12, { read: () => null, firstEntry: () => -1, free: () => 0, lastError: () => errno.ENOENT });
 };
 for (const name of ['apfs', 'hfs']) expect(() => verify(name)).not.toThrow();
 for (const name of ['smbfs', 'nfs', 'webdav', 'unknown']) expect(() => verify(name)).toThrow('local POSIX filesystem');
 expect(() => verify('apfs', 0)).toThrow('local POSIX filesystem');
 expect(() => verify('apfs', 0x00201000)).toThrow('local POSIX filesystem');
});
