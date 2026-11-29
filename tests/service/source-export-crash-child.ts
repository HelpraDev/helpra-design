import { createWorkspaceService } from '../../src/project/index.js';
import { ReviewStore } from '../../src/review/storage.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { SourceExportJobStore } from '../../src/source-export/job-store.js';
import { SourceExportManager } from '../../src/source-export/manager.js';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const [stateDir, spool, workingCopyId, contentRevision, crashPoint] = process.argv.slice(2);
if (!stateDir || !spool || !workingCopyId || !contentRevision) throw new Error('Incomplete owned fixture');
if (crashPoint === 'during-intent') {
 const rename = fs.rename;
 fs.rename = async (...args: Parameters<typeof rename>) => {
  if (typeof args[0] === 'string' && typeof args[1] === 'string' && /^\.job\.json\..*\.tmp$/.test(path.basename(args[0])) && path.basename(args[1]) === 'job.json') process.kill(process.pid, 'SIGKILL');
  return rename(...args);
 };
 syncBuiltinESMExports();
}
const workspace = await createWorkspaceService({ stateDir, watch: false });
const review = new ReviewStore(workspace);
const save = SourceExportJobStore.prototype.save;
if (crashPoint === 'before-intent') SourceExportJobStore.prototype.save = async function (this: SourceExportJobStore, ...args: Parameters<typeof save>) {
 if (args[0].phase === 'intent') process.kill(process.pid, 'SIGKILL');
 return save.apply(this, args);
};
const saveCheckpoint = SourceExportJobStore.prototype.saveCheckpoint;
SourceExportJobStore.prototype.saveCheckpoint = async function (this: SourceExportJobStore, ...args: Parameters<typeof saveCheckpoint>) {
 const saved = await saveCheckpoint.apply(this, args);
 process.kill(process.pid, 'SIGKILL');
 return saved;
};
const manager = new SourceExportManager({ directory: spool, quotaBytes: 200 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 }, workspace, { acquireMutationLease: id => review.acquire(id, 'review-mutations') }, new WorkBudget());
await manager.prepare({ requestId: 'crash-owned', workingCopyId, contentRevision });
await new Promise(() => {});
