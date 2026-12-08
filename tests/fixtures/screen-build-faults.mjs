import fs from 'node:fs';
import promises from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const { action, trigger, file, content, operation = 'rename', occurrence = 1, afterRename } = JSON.parse(process.env.HELPRA_TEST_SCREEN_BUILD_FAULT);
let matches = 0;
let armed = !afterRename;
function inject() {
  if (!armed || ++matches !== occurrence) return;
  if (action === 'write' || action === 'write-and-stop') fs.writeFileSync(file, content);
  if (action === 'stop' || action === 'write-and-stop') process.kill(process.pid, 'SIGKILL');
  if (action === 'remove') fs.unlinkSync(file);
  if (action === 'chmod') fs.chmodSync(file, 0);
  if (action === 'directory' || action === 'symlink') {
    fs.unlinkSync(file);
    if (action === 'directory') fs.mkdirSync(file);
    else fs.symlinkSync(content, file);
  }
}

const renameSync = fs.renameSync;
fs.renameSync = (source, target) => {
  renameSync(source, target);
  if (target === afterRename) armed = true;
  if (operation === 'rename' && target === trigger) inject();
};

const { openSync, lstatSync } = fs;
fs.openSync = (filename, flags, mode) => {
  const fd = openSync(filename, flags, mode);
  if (operation === 'openSync' && typeof flags === 'number' && filename === trigger) inject();
  return fd;
};
fs.lstatSync = (filename, options) => {
  const stat = lstatSync(filename, options);
  if (operation === 'lstatSync' && filename === trigger) inject();
  return stat;
};

const { link, mkdir, open, readdir, rename, rm, rmdir } = promises;
promises.open = async (filename, flags, mode) => {
  const handle = await open(filename, flags, mode);
  if (operation === 'open' && typeof flags === 'number' && filename === trigger) inject();
  return handle;
};
promises.rename = async (source, target) => {
  await rename(source, target);
  if (target === afterRename) armed = true;
  if (operation === 'rename' && target === trigger) inject();
};
promises.rm = async (filename, options) => {
  if (operation === 'rm-before' && filename === trigger) inject();
  await rm(filename, options);
  if (operation === 'rm-after' && filename === trigger) inject();
};
promises.rmdir = async (directory, options) => {
  await rmdir(directory, options);
  if (operation === 'rmdir' && directory === trigger) inject();
};
promises.mkdir = async (directory, options) => {
  const result = await mkdir(directory, options);
  if (operation === 'mkdir' && String(directory).startsWith(trigger + '.pending-')) inject();
  return result;
};
promises.link = async (source, target) => {
  await link(source, target);
  if (operation === 'link' && path.dirname(target).startsWith(trigger + path.sep + 'reaping-')) inject();
};
promises.readdir = async (directory, options) => {
  const entries = await readdir(directory, options);
  if (operation === 'readdir' && directory === trigger) inject();
  return entries;
};

syncBuiltinESMExports();
