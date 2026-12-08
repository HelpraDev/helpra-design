import { mkdtemp, mkdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openPreviewDeletion, type PreviewDeleteRequest } from '../../src/render/preview-delete-backend.js';
import { directoryStrategy, entryStat, identity } from '../../src/render/preview-cache-fs.js';
import { removePreviewContents } from '../../src/render/preview-cache-tree.js';

const platforms: NodeJS.Platform[] = process.platform === 'linux' ? ['linux', 'darwin', 'win32'] : ['darwin', 'win32'];

it.each(platforms)('verifies contained removal using the %s strategy', async platform => {
 const temporary = await mkdtemp(path.join(tmpdir(), 'helpra-preview-platform-'));
 const root = await realpath(temporary);
 const backend = await openPreviewDeletion();
 const calls: PreviewDeleteRequest[] = [];
 try {
  const build = path.join(root, 'build');
  const output = path.join(build, 'output');
  await mkdir(output, { recursive: true });
  const file = path.join(output, 'index.html');
  await writeFile(file, 'preview');
  const open = directoryStrategy(platform, undefined, async request => {
   calls.push(request);
   if (process.platform !== "linux" || request.descriptor !== undefined) return backend.remove(request);
   const native = await directoryStrategy()(request.parent);
   try { await backend.remove(native.childRequest(request.name, request.expected, request.directory)); }
   finally { await native.close(); }
  });
  const parent = await open(root);
  const directory = await open(build, parent);
  const linked = path.join(build, 'linked');
  await symlink(root, linked, 'junction');
  await expect(open(linked, directory)).rejects.toThrow('Directory identity or volume changed');
  await expect(open(root, directory)).rejects.toThrow('escapes');
  await expect(open(output, { ...directory, stat: { ...directory.stat, dev: 'other-volume' } })).rejects.toThrow('volume changed');
  await rm(linked);
  const members = new Map([
   ['output', { ...identity(await entryStat(output)), directory: true }],
   [path.join('output', 'index.html'), { ...identity(await entryStat(file)), directory: false }],
  ]);
  await expect(removePreviewContents(directory, build, members, new AbortController().signal)).resolves.toBe(7);
  await expect(stat(root)).resolves.toBeDefined();
  await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  await parent.removeChild('build', directory.stat, true);
  expect(calls.at(-1)).toMatchObject({ parent: root, parentIdentity: parent.stat, name: 'build', directory: true });
  if (platform === 'linux') expect(calls.every(call => Number.isInteger(call.descriptor))).toBe(true);
  await expect(stat(build)).rejects.toMatchObject({ code: 'ENOENT' });
  await directory.close();
  await parent.close();
 } finally { await backend.close(); await rm(root, { recursive: true, force: true }); }
});

it("rejects a mismatch in the high file ID or volume bytes and fails closed outside NTFS", async () => {
 const { verifyWindowsFileIdentity, windowsFileIdentity, verifyWindowsFilesystem } = await import("../../src/render/preview-delete-win32.js");
 const id = Buffer.alloc(24, 1);
 const expected = windowsFileIdentity(id);
 expect(() => verifyWindowsFileIdentity(id, expected)).not.toThrow();
 for (const index of [4, 20]) {
  const different = Buffer.from(id);
  different[index] = 2;
  expect(() => verifyWindowsFileIdentity(different, expected)).toThrow("128-bit");
 }
 expect(() => verifyWindowsFilesystem("ReFS")).toThrow("local NTFS");
 expect(() => verifyWindowsFilesystem("NTFS")).not.toThrow();
});
