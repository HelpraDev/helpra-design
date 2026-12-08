import { lstat, writeFile } from 'node:fs/promises';
import { isMissing } from './paths.js';

const transactions = {
  reserved: 'BEGIN IMMEDIATE',
  shared: 'BEGIN; SELECT name FROM sqlite_schema',
  exclusive: 'BEGIN EXCLUSIVE',
};
export type FileLeaseMode = keyof typeof transactions;

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function inspect(filename: string) {
  const stat = await lstat(filename);
  const uid = process.getuid?.();
  if (!stat.isFile() || stat.nlink !== 1 ||
      (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
    throw new Error('File lease requires a private ordinary file.');
  }
  return stat;
}

/** The OS releases the SQLite lock when the connection or its process closes. */
export async function tryAcquireFileLease(filename: string, mode: FileLeaseMode = 'reserved'): Promise<(() => void) | undefined> {
  const initial = await inspect(filename).catch(async (error: unknown) => {
    if (!isMissing(error)) throw error;
    try { await writeFile(filename, '', { flag: 'wx', mode: 0o600 }); }
    catch (race) { if (!hasCode(race, 'EEXIST')) throw race; }
    return inspect(filename);
  });
  // Read/write leases never write data. An empty database keeps SQLite in rollback journal mode.
  if (mode !== 'reserved' && initial.size !== 0) throw new Error('Shared and exclusive leases require an empty database.');
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(filename, { timeout: 0 });
  try {
    database.exec(transactions[mode]);
    const current = await inspect(filename);
    if (current.dev !== initial.dev || current.ino !== initial.ino) throw new Error('File lease changed.');
    let released = false;
    return () => {
      if (released) return;
      released = true;
      database.close();
    };
  } catch (error) {
    database.close();
    // SQLITE_BUSY is distinct from a corrupt database or unsafe lease path.
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) return undefined;
    throw error;
  }
}
