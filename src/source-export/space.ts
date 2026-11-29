import { lstat, readdir, realpath, statfs } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { contained } from '../project/paths.js';
import { assertExportCapacity, roundedAllocation, type ExportWriteBudget } from './capacity.js';

export interface ExportSpaceConfig {
 directory: string;
 quotaBytes: number;
 updaterReserveBytes: number;
 safetyFloorBytes: number;
 safetyInodes: number;
}

interface Usage { bytes: number; inodes: number }

/** Verify this is a distinct owned directory; the deployment owner verifies its backing device. */
export async function validateSpool(config: ExportSpaceConfig, excludedRoots: readonly string[]): Promise<string> {
 const directory = await realpath(config.directory), stat = await lstat(config.directory);
 const unsafePosixPermissions = typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0);
 if (directory !== config.directory || !stat.isDirectory() || stat.isSymbolicLink() || unsafePosixPermissions) throw new DesignError('export_storage_busy', 'Export spool ownership or permissions are unsafe');
 if (excludedRoots.some(root => contained(root, directory) || contained(directory, root))) throw new DesignError('export_storage_busy', 'Export spool must be separate from project and service storage');
 const volume = await statfs(directory);
 // Linux TMPFS_MAGIC and RAMFS_MAGIC cannot hold durable export evidence.
 if ([0x01021994, 0x858458f6].includes(volume.type >>> 0)) throw new DesignError('export_storage_busy', 'Export spool must use a disk-backed filesystem');
 for (const value of [config.quotaBytes, config.updaterReserveBytes, config.safetyFloorBytes, config.safetyInodes]) if (!Number.isSafeInteger(value) || value < 0) throw new DesignError('export_storage_busy', 'Export spool limits are invalid');
 if (!config.quotaBytes || !config.updaterReserveBytes || !config.safetyFloorBytes || !config.safetyInodes) throw new DesignError('export_storage_busy', 'Export spool limits must be configured');
 return directory;
}

async function usage(directory: string): Promise<Usage> {
 let bytes = 0, inodes = 0;
 const visit = async (target: string): Promise<void> => {
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory() && (!info.isFile() || info.nlink !== 1)) throw new DesignError('export_storage_busy', 'Export spool contains an unsafe member');
  bytes += info.blocks * 512; inodes++;
  if (!Number.isSafeInteger(bytes) || inodes > 200000) throw new DesignError('export_storage_busy', 'Export spool accounting exceeded its limit');
  if (info.isDirectory()) for (const name of await readdir(target)) await visit(path.join(target, name));
 };
 await visit(directory);
 return { bytes, inodes };
}

/** A single prepare owns a reservation; completed allocations reduce its remainder. */
export class ExportReservation implements ExportWriteBudget {
 private allocatedBytes = 0;
 private remainingBytes: number;
 private remainingInodes: number;
 private constructor(private readonly config: ExportSpaceConfig, private readonly usedBytes: number, bytes: number, inodes: number, readonly blockSize: number) {
  this.remainingBytes = bytes; this.remainingInodes = inodes;
 }
 static async begin(config: ExportSpaceConfig, plannedBytes: number, plannedInodes: number): Promise<ExportReservation> {
  const volume = await statfs(config.directory), existing = await usage(config.directory);
  const reservation = new ExportReservation(config, existing.bytes, roundedAllocation(plannedBytes, volume.bsize), plannedInodes, volume.bsize);
  await reservation.check();
  return reservation;
 }
 async check(): Promise<void> {
  const volume = await statfs(this.config.directory);
  if (volume.bsize !== this.blockSize || volume.ffree <= 0) throw new DesignError('export_storage_busy', 'Export filesystem accounting is unavailable');
  assertExportCapacity({
   quotaBytes: this.config.quotaBytes, usedBytes: this.usedBytes + this.allocatedBytes,
   reservedBytes: this.remainingBytes, additionalBytes: 0, availableBytes: volume.bavail * volume.bsize,
   updaterReserveBytes: this.config.updaterReserveBytes, safetyFloorBytes: this.config.safetyFloorBytes,
   availableInodes: volume.ffree, reservedInodes: this.remainingInodes, additionalInodes: 0, safetyInodes: this.config.safetyInodes,
  });
 }
 consume(bytes: number, inodes = 0): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(inodes) || inodes < 0 || bytes > this.remainingBytes || inodes > this.remainingInodes) throw new DesignError('export_storage_busy', 'Export exceeded its reserved storage');
  this.remainingBytes -= bytes; this.allocatedBytes += bytes; this.remainingInodes -= inodes;
 }
 async beforeWrite(bytes: number): Promise<void> {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.remainingBytes) throw new DesignError('export_storage_busy', 'Export exceeded its reserved storage');
  await this.check();
 }
 wrote(bytes: number): void { this.consume(bytes); }
 async createInode(kind: 'file' | 'directory'): Promise<void> { await this.check(); this.consume(kind === 'directory' ? this.blockSize : 0, 1); }
 finishFile(size: number): void { this.consume(roundedAllocation(size, this.blockSize) - size); }
}
