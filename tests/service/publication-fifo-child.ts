import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { treeMembers } from '../../src/publication/digests.js';
import { DesignError } from '../../src/contracts/common.js';
import { observeDirectoryListing } from '../fixtures/directory-listing.js';

const root = process.argv[2];
if (!root) throw new Error('Owned fixture root is required');
let swapped = false;
fs.opendir = observeDirectoryListing(fs.opendir, async (directory, entry) => {
 if (swapped || directory !== root || entry.name !== 'member.txt') return;
 if (!entry.isFile()) throw new Error('Fixture was not listed as an ordinary file');
 const filename = path.join(root, entry.name);
 await fs.rm(filename);
 await promisify(execFile)('mkfifo', [filename], { timeout: 1000, killSignal: 'SIGKILL' });
 if (!(await fs.lstat(filename)).isFIFO()) throw new Error('Fixture is not a FIFO');
 swapped = true;
 console.log(JSON.stringify({ event: 'listed-file-replaced-with-fifo' }));
});
syncBuiltinESMExports();
try { await treeMembers(root); process.exitCode = 1; }
catch (error) {
 if (!swapped || !(error instanceof DesignError) || error.code !== 'forbidden_path') throw error;
 console.log(JSON.stringify({ code: error.code }));
}
