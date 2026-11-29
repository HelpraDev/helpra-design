import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import { resolveProjectPath } from '../project/paths.js';

/** Open only a regular, unlinked project member; callers verify the content hash. */
export async function* readExportMember(root: string, relative: string, expectedSize: number): AsyncGenerator<Uint8Array> {
 const filename = await resolveProjectPath(root, relative, { internal: true });
 const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try {
  const before = await file.stat();
  if (!before.isFile() || before.nlink !== 1 || before.size !== expectedSize || before.size > 64 * 1024 * 1024) throw new DesignError('snapshot_unavailable', 'Export member is not an ordinary file of the expected size');
  let position = 0;
  while (position < before.size) {
   const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, before.size - position));
   const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
   if (!bytesRead) throw new DesignError('snapshot_unavailable', 'Export member ended unexpectedly');
   position += bytesRead;
   yield buffer.subarray(0, bytesRead);
  }
  const after = await file.stat();
  if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.nlink !== 1) throw new DesignError('snapshot_unavailable', 'Export member changed while reading');
 } finally { await file.close(); }
}
