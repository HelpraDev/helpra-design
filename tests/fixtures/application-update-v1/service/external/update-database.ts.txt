import { mkdtemp, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { externalStateFiles, sqliteSidecarFiles } from '../../project/design-workspace.js';
import { replaceFile } from '../../project/paths.js';
import { acquireInstanceLease, inspectSqliteSidecars } from './instance-lease.js';
import { createPrivateFile, inspectPrivateFile, syncDirectory } from './private-storage.js';

async function writeSnapshot(database: string, snapshot: string): Promise<void> {
  await createPrivateFile(snapshot);
  const source = new DatabaseSync(database, { readOnly: true, allowExtension: false });
  try { await backup(source, snapshot); }
  finally { source.close(); }

  // SQLite's backup includes committed WAL pages. Publish a single, self-contained file.
  const image = new DatabaseSync(snapshot, { allowExtension: false });
  try {
    image.exec('PRAGMA synchronous = FULL');
    if (image.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete' ||
        image.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
      throw new Error('The pre-update database snapshot could not be verified.');
    }
  } finally { image.close(); }
  const handle = await open(snapshot, 'r+');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

export async function snapshotUpdateDatabase(updateDir: string) {
  const stateDir = path.dirname(updateDir);
  const database = path.join(stateDir, externalStateFiles.database);
  if (!await inspectPrivateFile(database)) return;

  const release = await acquireInstanceLease(stateDir);
  try {
    await inspectSqliteSidecars(database);
    const directory = await mkdtemp(path.join(updateDir, '.database-snapshot-'));
    const snapshot = path.join(directory, externalStateFiles.database);
    const remove = () => rm(directory, { recursive: true, force: true });
    try {
      await writeSnapshot(database, snapshot);
      await syncDirectory(directory);
      await syncDirectory(updateDir);
    } catch (error) {
      await remove();
      throw error;
    }

    async function restore(): Promise<void> {
      const release = await acquireInstanceLease(stateDir);
      try {
        if (!await inspectPrivateFile(snapshot)) throw new Error('The pre-update database snapshot is missing.');
        for (const sidecar of sqliteSidecarFiles(database)) await rm(sidecar, { force: true });
        await replaceFile(snapshot, database);
        await syncDirectory(stateDir);
      } finally { release(); }
    }
    return { restore, remove };
  } finally { release(); }
}
