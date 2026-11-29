import { copyFile, lstat, mkdtemp, open, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { collectLocalDependencies } from '../../src/project/dependencies.js';
import { readProjectBytes } from '../../src/project/paths.js';
import { SearchBudget } from '../../src/search/budget.js';
import { parseReact } from '../../src/search/jsx.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { findElements } from '../../src/search/find-elements.js';

vi.mock('node:fs/promises', async importOriginal => {
 const fs = await importOriginal<typeof import('node:fs/promises')>();
 return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open), realpath: vi.fn(fs.realpath) };
});

let directory: string, root: string, workingCopyId: string, revision: string, savedManifest: string;
let workspace: Awaited<ReturnType<typeof createWorkspaceService>>;
const key = new Uint8Array(32), scope = { artboardId: 'artboard-landing-desktop' };
const limit = { code: 'resource_limit' };
beforeAll(async () => {
 directory = await mkdtemp(path.join(tmpdir(), 'element-budget-'));
 root = path.join(directory, 'project');
 await createDemoProject(root);
 workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 const project = await workspace.openProject({ rootPath: root });
 workingCopyId = project.workingCopyId;
 revision = project.contentRevision;
 savedManifest = path.join(root, historyPrefix(revision), 'manifest.json');
 await workspace.ensureSnapshot(workingCopyId, revision);
});
afterAll(async () => { await workspace?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

test('scoped unpinned discovery rejects an oversized unrelated file before opening it', async () => {
 const unrelated = path.join(root, 'assets/unrelated.bin');
 await writeFile(unrelated, '');
 await truncate(unrelated, 4 * 1024 * 1024 + 1);
 vi.mocked(open).mockClear();
 try {
  await expect(findElements(workspace, { workingCopyId, scope }, key)).rejects.toMatchObject(limit);
  expect(vi.mocked(open).mock.calls.map(([file]) => file)).not.toContain(unrelated);
  expect(vi.mocked(open).mock.calls.map(([file]) => file)).not.toContain(savedManifest);
 } finally { await rm(unrelated); }
});

test('a new live revision can still create and resume a verified snapshot', async () => {
 const file = path.join(root, 'src/landing.html'), original = await readFile(file);
 try {
  await writeFile(file, '<p>ΟΣ</p><p>ΟΣ</p>');
  const first = await findElements(workspace, { workingCopyId, scope, text: 'ς', limit: 1 }, key);
  expect(first.contentRevision).not.toBe(revision);
  expect(first.total).toBe(2);
  expect(first.nextCursor).toBeTruthy();
  await writeFile(file, original);
  const second = await findElements(workspace, { workingCopyId, scope, text: 'Σ', cursor: first.nextCursor }, key);
  expect(second).toMatchObject({ contentRevision: first.contentRevision, matches: [{ textSnippet: 'ΟΣ' }] });
 } finally { await writeFile(file, original); }
});

test('pinned searches reject an oversized manifest before reading any of its bytes', async () => {
 const original = await readFile(savedManifest);
 await truncate(savedManifest, 4 * 1024 * 1024 + 1);
 const handle = await open(savedManifest, 'r');
 const read = vi.spyOn(handle, 'read'), readAll = vi.spyOn(handle, 'readFile');
 vi.mocked(open).mockResolvedValueOnce(handle);
 try {
  await expect(findElements(workspace, { workingCopyId, scope, contentRevision: revision }, key)).rejects.toMatchObject(limit);
  expect(read).not.toHaveBeenCalled();
  expect(readAll).not.toHaveBeenCalled();
 } finally { await handle.close(); await writeFile(savedManifest, original); }
});

test('manifest parsing charges structural nodes before schema validation', async () => {
 const original = await readFile(savedManifest);
 try {
  await writeFile(savedManifest, '[' + '0,'.repeat(1_000_000) + '0]');
  await expect(findElements(workspace, { workingCopyId, scope, contentRevision: revision }, key)).rejects.toMatchObject(limit);
 } finally { await writeFile(savedManifest, original); }
});

test('manifest reads recheck the canonical name and compare the opened inode before reading', async () => {
 const copy = path.join(directory, 'manifest-copy.json');
 await copyFile(savedManifest, copy);
 const otherHandle = await open(copy, 'r');
 const read = vi.spyOn(otherHandle, 'read'), readAll = vi.spyOn(otherHandle, 'readFile');
 vi.mocked(realpath).mockClear();
 vi.mocked(open).mockClear().mockResolvedValueOnce(otherHandle);
 try {
  await expect(workspace.openSnapshot(workingCopyId, revision, { requireSaved: true })).rejects.toMatchObject({ code: 'symlink_escape' });
  const canonicalCheck = vi.mocked(realpath).mock.calls.findLastIndex(([filename]) => filename === savedManifest);
  expect(canonicalCheck).toBeGreaterThanOrEqual(0);
  expect(vi.mocked(realpath).mock.invocationCallOrder[canonicalCheck]).toBeGreaterThan(vi.mocked(open).mock.invocationCallOrder[0]!);
  expect(read).not.toHaveBeenCalled();
  expect(readAll).not.toHaveBeenCalled();
 } finally { await otherHandle.close(); }
});

test('manifest reads reject a changed canonical name even for an unchanged inode', async () => {
 const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
 let opened = false;
 vi.mocked(open).mockImplementationOnce(async (...args) => {
  const handle = await fs.open(...args);
  opened = true;
  return handle;
 });
 const canonical = vi.mocked(realpath).mockImplementation(file =>
  fs.realpath(opened && file === savedManifest ? root : file));
 try {
  await expect(workspace.openSnapshot(workingCopyId, revision, { requireSaved: true })).rejects.toMatchObject({ code: 'symlink_escape' });
 } finally { canonical.mockRestore(); }
});

const malformed = '<section>';

test('element search rejects nine malformed TSX characters before parsing with 40 nodes left', () => {
 const budget = new SearchBudget(), run = vi.spyOn(budget, 'runSync');
 budget.nodes(1_000_000 - 40);
 expect(() => parseReact(malformed, 'board.tsx', 'default', budget)).toThrow(expect.objectContaining(limit));
 expect(run).not.toHaveBeenCalled();
});

test('unpinned dependency discovery applies the same 40-node preflight to malformed TSX', async () => {
 const budget = new SearchBudget(), run = vi.spyOn(budget, 'runSync');
 const relative = 'board.tsx';
 await writeFile(path.join(directory, relative), malformed);
 // Discovery charges one pending entry and one path segment before parser admission.
 budget.nodes(1_000_000 - 42);
 await expect(collectLocalDependencies(directory, [relative], budget)).rejects.toMatchObject(limit);
 expect(run).not.toHaveBeenCalled();
});

test.each(['ino', 'dev'] as const)('post-open containment checks adjacent 64-bit %s values before reading', async field => {
 const relative = 'identity.json', filename = path.join(directory, relative);
 await writeFile(filename, '{}');
 const handle = await open(filename, 'r');
 const opened = await handle.stat({ bigint: true }), named = await handle.stat({ bigint: true });
 opened[field] = 2n ** 60n;
 named[field] = opened[field] + 1n;
 expect(Number(named[field])).toBe(Number(opened[field]));

 vi.mocked(lstat).mockClear().mockResolvedValueOnce(await handle.stat()).mockResolvedValueOnce(named);
 const stat = vi.spyOn(handle, 'stat').mockResolvedValueOnce(opened);
 const read = vi.spyOn(handle, 'read');
 vi.mocked(open).mockResolvedValueOnce(handle);
 try {
  await expect(readProjectBytes(directory, relative, true)).rejects.toMatchObject({ code: 'symlink_escape' });
  expect(stat).toHaveBeenCalledWith({ bigint: true });
  expect(lstat).toHaveBeenLastCalledWith(filename, { bigint: true });
  expect(read).not.toHaveBeenCalled();
 } finally { await handle.close(); }
});
