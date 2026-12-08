import assert from 'node:assert/strict';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const screenBuildFault = fileURLToPath(new URL('./screen-build-faults.mjs', import.meta.url));
export const crashOutputs = ['src/crash-a.css', 'src/crash-b.css'];
export type RunBuild = (args: readonly string[], fault?: {
  action: 'stop' | 'write' | 'write-and-stop' | 'remove' | 'chmod' | 'directory' | 'symlink';
  trigger: string;
  file?: string;
  content?: string;
  operation?: 'mkdir' | 'link' | 'readdir' | 'open' | 'openSync' | 'lstatSync' | 'rm-before' | 'rm-after' | 'rmdir';
  occurrence?: number;
  afterRename?: string;
}) => Promise<{ stdout: string }>;

async function privateFiles(root: string) {
  const local = path.join(root, '.system/local');
  const inventory = (await readdir(local, { recursive: true, withFileTypes: true }))
    .filter(entry => !path.relative(local, path.join(entry.parentPath, entry.name)).startsWith('checkpoint-'))
    .sort((left, right) => path.join(left.parentPath, left.name).localeCompare(path.join(right.parentPath, right.name)));
  return Promise.all(inventory.map(async entry => {
    const filename = path.join(entry.parentPath, entry.name);
    const relative = path.relative(root, filename);
    const text = entry.isFile() ? await readFile(filename, 'utf8') : null;
    return [relative, entry.name === 'source-view' && text && /^[a-f0-9-]{36}$/u.test(text) ? 'live view' : text];
  }));
}

export async function checkScreenBuildCrash(root: string, build: RunBuild, hooks?: {
  beforeInterruption(): Promise<void>;
  afterInterruption(): Promise<void>;
  afterRollback(): Promise<void>;
  afterRebuild(): Promise<void>;
}): Promise<void> {
  const css = (color: string) => `.card{color:${color}}`;
  const update = (color: string) => Promise.all(crashOutputs.map(file =>
    writeFile(path.join(root, file + '.tokens.json'), JSON.stringify({ schemaVersion: 1, template: css(color) }))));
  const readOutputs = () => Promise.all(crashOutputs.map(file => readFile(path.join(root, file), 'utf8')));

  await update('red');
  await build([]);
  await hooks?.beforeInterruption();
  const sourceInventory = (await readdir(path.join(root, 'src'), { recursive: true })).sort();
  const cleanState = await privateFiles(root);
  await update('blue');
  const target = await realpath(path.join(root, 'src/crash-a.css'));
  await assert.rejects(build([], { action: 'stop', trigger: target }), { signal: 'SIGKILL' });
  const mixed = [css('blue'), css('red')];
  assert.deepEqual(await readOutputs(), mixed);
  const interruptedState = await privateFiles(root);
  assert(interruptedState.some(([file]) => file?.endsWith('journal.json')));
  assert(interruptedState.some(([file]) => file?.endsWith('source.lock')));
  await hooks?.afterInterruption();
  await assert.rejects(build(['--check']), { code: 1, stderr: /interrupted screen build/i });
  assert.deepEqual(await readOutputs(), mixed);
  assert.deepEqual(await privateFiles(root), interruptedState);

  // Recovery must precede planning. With the old sources restored, both targets are already current after rollback.
  await update('red');
  assert.match((await build([])).stdout, /0 rebuilt output/);
  assert.deepEqual(await readOutputs(), [css('red'), css('red')]);
  assert.deepEqual(await privateFiles(root), cleanState);
  await hooks?.afterRollback();
  await update('blue');
  await build([]);
  assert.deepEqual(await readOutputs(), [css('blue'), css('blue')]);
  await build(['--check']);
  assert.deepEqual((await readdir(path.join(root, 'src'), { recursive: true })).sort(), sourceInventory);
  assert.deepEqual(await privateFiles(root), cleanState);
  await hooks?.afterRebuild();
}
