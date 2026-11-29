import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manifestSchema } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import * as projectPaths from '../../src/project/paths.js';
import * as revisions from '../../src/project/revisions.js';
import { createWorkspaceService, type ProjectWorkspace } from '../../src/project/workspace.js';

describe('one current project and revision read', () => {
 let directory: string, root: string, workingCopyId: string;
 let workspace: ProjectWorkspace;
 beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-project-context-'));
  root = path.join(directory, 'project');
  await createDemoProject(root);
  workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
  workingCopyId = (await workspace.openProject({ rootPath: root })).workingCopyId;
 });
 afterEach(async () => { vi.restoreAllMocks(); await workspace?.close(); await rm(directory, { recursive: true, force: true }); });

 it('hashes the real source once per call and observes subsequent source edits', async () => {
  const scan = vi.spyOn(revisions, 'scanRevision');
  const first = await workspace.getProjectRevision(workingCopyId);
  expect(scan).toHaveBeenCalledOnce();
  expect(first.project.contentRevision).toBe(first.revision.contentRevision);
  expect(first.project.manifest).toEqual(manifestSchema.parse(JSON.parse(await readFile(path.join(root, 'design.manifest.json'), 'utf8'))));
  for (const file of first.revision.files) {
   const bytes = await readFile(path.join(root, file.path));
   expect(file).toMatchObject({ hash: projectPaths.hashBytes(bytes), size: bytes.length });
  }
  expect(first.revision.contentRevision).toBe(projectPaths.hashBytes(JSON.stringify(first.revision.files.map(({ path, hash }) => ({ path, hash })))));
  await writeFile(path.join(root, 'src/changed.txt'), 'new source input');
  const second = await workspace.getProjectRevision(workingCopyId);
  expect(scan).toHaveBeenCalledTimes(2);
  expect(second.project.contentRevision).toBe(second.revision.contentRevision);
  expect(second.revision.contentRevision).not.toBe(first.revision.contentRevision);
  expect(second.revision.files.find(file => file.path === 'src/changed.txt')?.hash).toBe(projectPaths.hashBytes('new source input'));
 });

 it('rejects metadata changed after loading even when the scan matches the newer manifest bytes', async () => {
  const scan = revisions.scanRevision;
  vi.spyOn(revisions, 'scanRevision').mockImplementation(async (...args) => {
   const manifestPath = path.join(root, 'design.manifest.json');
   const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
   await writeFile(manifestPath, JSON.stringify({ ...manifest, name: 'Changed after load' }));
   return scan(...args);
  });
  await expect(workspace.getProjectRevision(workingCopyId)).rejects.toMatchObject({ code: 'source_conflict' });
 });

 it('retains registered project identity and unknown/closed workspace failures', async () => {
  const read = vi.spyOn(projectPaths, 'readProjectBytes');
  await expect(workspace.getProjectRevision('wc-unknown')).rejects.toMatchObject({ code: 'project_not_registered' });
  expect(read).not.toHaveBeenCalled();
  const manifestPath = path.join(root, 'design.manifest.json');
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, projectId: 'project-changed' }));
  const scan = vi.spyOn(revisions, 'scanRevision');
  await expect(workspace.getProjectRevision(workingCopyId)).rejects.toMatchObject({ code: 'source_conflict' });
  expect(scan).not.toHaveBeenCalled();
  await workspace.close();
  await expect(workspace.getProjectRevision(workingCopyId)).rejects.toMatchObject({ code: 'service_unavailable' });
 });
});
