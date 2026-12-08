import { closeSync, readSync } from 'node:fs';
import { endianness } from 'node:os';
import type koffi from 'koffi';

const nonblockingFids = 0x203; // FAN_REPORT_FID | FAN_CLOEXEC | FAN_NONBLOCK
const markAdd = 1, access = 1, modify = 2, attributeChanged = 4, metadataLength = 24;
const littleEndian = endianness() === 'LE';

/** A file lease does not exclude metadata operations by name or read-only fd.
 * Observe this inode alone. fanotify keeps events from different tasks distinct,
 * even if both only changed ctime; an unprivileged listener gets pid 0 for peers. */
export function linuxAttributeWitness(lib: ReturnType<typeof koffi.load>) {
 const init = lib.func('fanotify_init', 'int', ['uint', 'uint']);
 const mark = lib.func('fanotify_mark', 'int', ['int', 'uint', 'uint64_t', 'int', 'str']);
 return (fd: number, work: () => string | undefined) => {
  const group = init(nonblockingFids, 0) as number;
  if (group < 0) throw new Error('Cannot observe shared preview metadata changes');
  try {
   // fsnotify reports an atime-only or mtime-only update as ACCESS or MODIFY.
   if (mark(group, markAdd, access | modify | attributeChanged, fd, null) !== 0) throw new Error('Cannot watch the shared preview inode');
   const changed = work();
   const bytes = Buffer.alloc(512);
   const event = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
   let ownEvents = 0;
   for (;;) {
    let size: number;
    try { size = readSync(group, bytes, 0, bytes.length, null); }
    catch (error) { if (error instanceof Error && 'code' in error && error.code === 'EAGAIN') break; throw error; }
    // Exactly one native unlink is allowed. Reject overflow, foreign tasks,
    // unknown kernel ABI, extra events and missing confirmation.
    if (++ownEvents > 1 || size < metadataLength || event.getUint32(0, littleEndian) !== size ||
        event.getUint8(4) !== 3 || event.getUint16(6, littleEndian) !== metadataLength ||
        event.getBigUint64(8, littleEndian) !== BigInt(attributeChanged) ||
        event.getInt32(16, littleEndian) !== -1 || event.getInt32(20, littleEndian) !== process.pid) {
     throw new Error('Unattributed shared preview metadata change');
    }
   }
   if (ownEvents !== Number(changed !== undefined)) throw new Error('Unconfirmed shared preview metadata change');
   return changed;
  } finally { closeSync(group); }
 };
}
