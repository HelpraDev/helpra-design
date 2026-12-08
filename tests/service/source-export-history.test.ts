import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { inventoryHistory } from '../../src/source-export/history.js';
import { readExportMember } from '../../src/source-export/member-reader.js';
import { writeSourceArchive } from '../../src/source-export/archive.js';
import { open } from 'node:fs/promises';
import { unlimitedExportBudget } from './source-export-fixture.js';

test('history inventory includes every complete snapshot, excludes pending and rejects extra or tampered members', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'source-history-'));
 const root = path.join(directory, 'project');
 await createDemoProject(root);
 const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 try {
  const project = await workspace.openProject({ rootPath: root });
  const saved = await workspace.ensureSnapshot(project.workingCopyId, project.contentRevision);
  await mkdir(path.join(root, '.system/history/pending-owned'));
  await writeFile(path.join(root, '.system/history/pending-owned/partial'), 'pending');
  const inventory = await inventoryHistory(root, project.contentRevision);
  expect(inventory.revisions).toEqual([project.contentRevision]);
  expect(inventory.members.length).toBe(saved.files.length * 2 + 2);
  expect(inventory.members).toContainEqual(expect.objectContaining({
   relative: `.system/history/${project.contentRevision.slice(7)}/rollback-checkpoint.json`,
  }));
  expect(inventory.members.some(file => file.path.includes('pending-owned'))).toBe(false);
  const historyRoot = path.join(root, '.system/history', project.contentRevision.slice(7));
  await writeFile(path.join(historyRoot, 'files/unlisted.txt'), 'unexpected');
  await expect(inventoryHistory(root, project.contentRevision)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await rm(path.join(historyRoot, 'files/unlisted.txt'));
  const victim = saved.files[0];
  if (!victim) throw new Error('Fixture lacks snapshot members');
  const filename = path.join(historyRoot, 'files', victim.path);
  const original = await readFile(filename);
  await writeFile(filename, Buffer.alloc(original.length, 0x21));
  const file = await open(path.join(directory, 'owned.part'), 'wx');
  try {
   const selected = inventory.members.find(item => item.relative.endsWith(`/files/${victim.path}`));
   if (!selected) throw new Error('Fixture lacks selected inventory member');
   await expect(writeSourceArchive(file, [{ path: selected.path, size: selected.size, sha256: selected.sha256, read: () => readExportMember(root, selected.relative, selected.size) }], Buffer.from('{}'), unlimitedExportBudget)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  } finally { await file.close(); }
 } finally { await workspace.close(); await rm(directory, { recursive: true, force: true }); }
}, 15000);
