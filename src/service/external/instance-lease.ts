import path from 'node:path';
import { externalError } from '../../contracts/external.js';
import { externalStateFiles, sqliteSidecarFiles } from '../../project/design-workspace.js';
import { tryAcquireFileLease } from '../../project/file-lease.js';
import { ensurePrivateFile, inspectPrivateFile } from './private-storage.js';

export async function inspectSqliteSidecars(filename: string): Promise<boolean> {
  const sidecars = await Promise.all(sqliteSidecarFiles(filename).map(inspectPrivateFile));
  return sidecars.some(Boolean);
}

export async function acquireInstanceLease(stateDir: string): Promise<() => void> {
  const filename = path.join(stateDir, externalStateFiles.lease);
  await inspectSqliteSidecars(filename);
  await ensurePrivateFile(filename);
  // This connection holds a write reservation on its own file until shutdown or process death.
  const release = await tryAcquireFileLease(filename);
  if (!release) throw externalError('external_instance_busy');
  return release;
}
