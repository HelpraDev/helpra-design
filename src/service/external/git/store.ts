import type { DatabaseSync } from 'node:sqlite';
import { pendingSource } from './binding-state.js';
import { finishIntent, prepareIntent, preparedIntents, readIntent, sealIntent, settleIntent } from './intent-store.js';
import { readImportReceiptHistory } from './import-receipt-store.js';
import { advanceBlockedJob, advanceInitialJob, advanceInitialProject, blockJob, blockedJob, claimJob, finishJob, peekGitJob, readDestination, recordCommit, retryJob } from './job-store.js';
import type { SyncCommand } from './protocol.js';

export function gitSyncStore(db: DatabaseSync, input: SyncCommand): unknown {
  switch (input.action) {
    case 'readIntent': return readIntent(db, input);
    case 'prepareIntent': return prepareIntent(db, input);
    case 'sealIntent': return sealIntent(db, input);
    case 'finishIntent': return finishIntent(db, input);
    case 'settleIntent': return settleIntent(db, input);
    case 'preparedIntents': return preparedIntents(db, input);
    case 'saveResponse': return db.prepare("UPDATE source_intents SET response_json = ? WHERE id = ? AND state = 'applied' AND response_json IS NULL")
      .run(JSON.stringify(input.response), input.id).changes === 1;
    case 'readDestination': return readDestination(db, input);
    case 'readImportReceiptHistory': return readImportReceiptHistory(db, input);
    case 'hasPendingSource': return pendingSource(db, input.projectKey);
    case 'recoverJobs': db.exec("UPDATE git_jobs SET state = 'queued' WHERE state = 'running'"); return null;
    case 'peekGitJob': return peekGitJob(db, input);
    case 'claimJob': return claimJob(db, input);
    case 'recordCommit': return recordCommit(db, input);
    case 'finishJob': return finishJob(db, input);
    case 'blockJob': return blockJob(db, input);
    case 'retryJob': return retryJob(db, input);
    case 'blockedJob': return blockedJob(db, input);
    case 'advanceBlockedJob': return advanceBlockedJob(db, input);
    case 'advanceInitialProject': return advanceInitialProject(db, input);
    case 'advanceInitialJob': return advanceInitialJob(db, input);
  }
}
