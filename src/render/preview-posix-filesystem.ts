import { endianness } from 'node:os';

const linuxPosixTypes = new Set([
 0xef53,      // ext2, ext3 and ext4
 0x58465342,  // XFS
 0x9123683e,  // Btrfs
 0x01021994,  // tmpfs
 0x2fc12fc1,  // ZFS
 0xf2f52010,  // F2FS
 0xca451a4e,  // bcachefs
]);
const darwinPosixTypes = new Set(['apfs', 'hfs']);
const darwinLocal = 0x1000; // MNT_LOCAL
const darwinIgnoreOwnership = 0x00200000; // MNT_IGNORE_OWNERSHIP
const nativeEndian = endianness();

export function verifyLinuxFilesystem(info: Buffer, wordSize: number): void {
 if ((wordSize !== 4 && wordSize !== 8) || info.length < wordSize) throw new Error('Unsupported Linux statfs ABI');
 // f_type is the first native long. Filesystem magics occupy its low 32 bits.
 const type = nativeEndian === 'LE' ? info.readUInt32LE(0) : info.readUInt32BE(wordSize - 4);
 if (!linuxPosixTypes.has(type)) throw new Error('Quarantine requires a verified local POSIX filesystem');
}

export function verifyDarwinFilesystem(info: Buffer): void {
 // statfs64 has f_flags at byte 64 and the 16-byte f_fstypename at byte 72.
 if (info.length < 88) throw new Error('Incomplete Darwin statfs');
 const name = info.subarray(72, 88);
 const nul = name.indexOf(0);
 const flags = info.readUInt32LE(64);
 if (!(flags & darwinLocal) || (flags & darwinIgnoreOwnership) || nul < 0 ||
     !darwinPosixTypes.has(name.toString('latin1', 0, nul))) {
  throw new Error('Quarantine requires a verified local POSIX filesystem');
 }
}
