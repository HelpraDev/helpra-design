import { DatabaseSync } from 'node:sqlite';
import { lstat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../project/paths.js';
import type { EntryIdentity } from './preview-cache-fs.js';

export type PreviewLinkCommand =
 | { action: 'watch'; slot: string; entries: EntryIdentity[] }
 | { action: 'confirm'; slot: string; expected: EntryIdentity; current: EntryIdentity }
 | { action: 'forget'; id: string };

/** Only the worker holding the private deletion lease opens this durable ledger. */
export async function openLinkProgress(directory: string) {
 const filename = path.join(directory, 'links.sqlite');
 try { await writeFile(filename, '', { flag: 'wx', mode: 0o600 }); }
 catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
 for (const suffix of ['', '-journal', '-wal', '-shm']) {
  const stat = await lstat(filename + suffix).catch(error => { if (!suffix || !isMissing(error)) throw error; });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
   throw new Error('Unsafe preview link progress file');
  }
 }
 const db = new DatabaseSync(filename);
 try {
  db.exec(`PRAGMA journal_mode=WAL;
   PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS witness (
    slot TEXT, dev TEXT, ino TEXT, approved TEXT, latest TEXT, PRIMARY KEY(slot,dev,ino,approved)
   ) WITHOUT ROWID;
   CREATE INDEX IF NOT EXISTS inode ON witness(dev,ino,latest);`);
  const insert = db.prepare('INSERT OR IGNORE INTO witness VALUES (?,?,?,?,?)');
  const confirm = db.prepare('SELECT 1 FROM witness WHERE slot=? AND dev=? AND ino=? AND approved=? AND latest=?');
  const update = db.prepare('UPDATE witness SET latest=? WHERE dev=? AND ino=? AND latest=?');
  const forget = db.prepare('DELETE FROM witness WHERE slot GLOB ?');
  return {
   command(job: PreviewLinkCommand) {
    if (job.action === 'forget') { forget.run(job.id + '.*'); return; }
    if (job.action === 'confirm') {
     const { expected, current } = job;
     if (expected.dev === current.dev && expected.ino === current.ino &&
         confirm.get(job.slot, expected.dev, expected.ino, expected.changed, current.changed)) return 'confirmed';
     return;
    }
    db.exec('BEGIN');
    try {
     for (const entry of job.entries) insert.run(job.slot, entry.dev, entry.ino, entry.changed, entry.changed);
     db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
   },
   record(entry: EntryIdentity, changed: string) {
    // Commit before acknowledging unlink. A crash before the commit leaves the
    // old witness intact: recovery holds any survivor with an unexplained ctime.
    update.run(changed, entry.dev, entry.ino, entry.changed);
   },
   close: () => db.close(),
  };
 } catch (error) { db.close(); throw error; }
}
