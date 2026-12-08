import { createHash, randomUUID } from 'node:crypto';
import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { migrations } from '../../src/service/external/migrations.js';
import { createPrivateFile, ensurePrivateDirectory } from '../../src/service/external/private-storage.js';

export async function copyExternalSnapshot(stateDir: string, schemaVersion: number): Promise<string> {
  const backups = path.join(stateDir, externalStateFiles.backups);
  const snapshot = path.join(backups, `schema-${schemaVersion}-${randomUUID()}`);
  await ensurePrivateDirectory(backups);
  await ensurePrivateDirectory(snapshot);
  const filename = path.join(snapshot, externalStateFiles.database);
  await copyFile(path.join(stateDir, externalStateFiles.database), filename);
  await createPrivateFile(path.join(snapshot, 'metadata.json'), JSON.stringify({
    schemaVersion,
    migrations: migrations.slice(0, schemaVersion).map(({ version, sql }) => ({
      version, checksum: createHash('sha256').update(sql).digest('hex'),
    })),
    databaseChecksum: createHash('sha256').update(await readFile(filename)).digest('hex'),
  }) + '\n');
  return path.basename(snapshot);
}
