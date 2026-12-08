import { randomUUID } from 'node:crypto';
import { open, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from '../project/paths.js';

export async function publishPreviewState(target: string, value: string): Promise<void> {
 const temporary = target + '.' + randomUUID() + '.tmp';
 try {
  await writeFile(temporary, value, { flag: 'wx', mode: 0o600, flush: true });
  await replaceFile(temporary, target);
  if (process.platform !== 'win32') {
   const parent = await open(path.dirname(target), 'r');
   try { await parent.sync(); } finally { await parent.close(); }
  }
 } finally { await unlink(temporary).catch(() => undefined); }
}
