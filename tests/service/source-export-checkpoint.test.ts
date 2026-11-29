import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { acquireSourceLock } from '../../src/project/locks.js';
import { ReviewStore } from '../../src/review/storage.js';
import { createSourceCheckpoint } from '../../src/source-export/checkpoint.js';
import { unlimitedExportBudget } from './source-export-fixture.js';

// The durable export spool requires POSIX directory fsync and inode accounting.
test.runIf(process.platform !== 'win32')('persists the pinned source and review inventory while source and review locks remain held', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'source-checkpoint-'));
 const root = path.join(directory, 'project'), stage = path.join(directory, 'stage');
 await createDemoProject(root); await mkdir(stage);
 const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 try {
  const project = await workspace.openProject({ rootPath: root });
  const store = new ReviewStore(workspace);
  let persisted = false, admitted = false;
  const checkpoint = await createSourceCheckpoint(workspace, { acquireMutationLease: id => store.acquire(id, 'review-mutations') }, project, stage,
   async (history, reviewBytes) => { expect(history.length).toBeGreaterThan(1); expect(reviewBytes).toEqual([]); admitted = true; }, unlimitedExportBudget,
   async value => {
    expect(admitted).toBe(true);
    await expect(acquireSourceLock(root)).rejects.toMatchObject({ code: 'writer_busy' });
    expect(value.contentRevision).toBe(project.contentRevision);
    persisted = true;
   });
  expect(persisted).toBe(true);
  expect(checkpoint.historyRevisions).toContain(project.contentRevision);
  const release = await acquireSourceLock(root); await release();
 } finally { await workspace.close(); await rm(directory, { recursive: true, force: true }); }
}, 15000);
