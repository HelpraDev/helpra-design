import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { tryAcquireFileLease } from '../project/file-lease.js';

export async function acquireKernelExportLease(root: string): Promise<() => Promise<void>> {
 try {
  const release = await tryAcquireFileLease(path.join(root, '.prepare.flock'));
  if (release) return async () => { release(); };
 } catch {
  throw new DesignError('export_busy', 'Export lease needs inspection');
 }
 throw new DesignError('export_busy', 'Another source export is preparing');
}
