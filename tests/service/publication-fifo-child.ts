import fs from 'node:fs/promises';
import { Dirent } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { treeMembers } from '../../src/publication/digests.js';
import { DesignError } from '../../src/contracts/common.js';

const root = process.argv[2];
if (!root) throw new Error('Owned fixture root is required');
let swapped = false;
fs.readdir = new Proxy(fs.readdir, {
 async apply(target, receiver, args) {
  const entries: unknown = await Reflect.apply(target, receiver, args);
  if (!swapped && String(args[0]) === root) {
   if (!Array.isArray(entries) || !entries.some((entry: unknown) => entry instanceof Dirent && entry.name === 'member.txt' && entry.isFile())) throw new Error('Fixture was not listed as an ordinary file');
   const filename = path.join(root, 'member.txt');
   await fs.rm(filename);
   await promisify(execFile)('mkfifo', [filename], { timeout: 1000, killSignal: 'SIGKILL' });
   if (!(await fs.lstat(filename)).isFIFO()) throw new Error('Fixture is not a FIFO');
   swapped = true;
   console.log(JSON.stringify({ event: 'listed-file-replaced-with-fifo' }));
  }
  return entries;
 },
});
syncBuiltinESMExports();
try { await treeMembers(root); process.exitCode = 1; }
catch (error) {
 if (!swapped || !(error instanceof DesignError) || error.code !== 'forbidden_path') throw error;
 console.log(JSON.stringify({ code: error.code }));
}
