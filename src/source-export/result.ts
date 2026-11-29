import { DesignError } from '../contracts/common.js';
import type { SourceExportResult } from '../contracts/source-export.types.js';
import type { SourceExportJob } from './job-store.js';
import type { SourceExportTickets } from './tickets.js';

export function sourceExportResult(job: SourceExportJob, tickets: SourceExportTickets, origin: string): SourceExportResult {
 const common = { requestId: job.requestId, exportId: job.exportId, workingCopyId: job.workingCopyId, contentRevision: job.contentRevision };
 if (job.phase === 'intent' || job.phase === 'checkpoint') return { ...common, state: 'preparing' };
 if (job.phase === 'failed') return { ...common, state: 'failed', errorCode: job.errorCode };
 if (job.phase === 'expired' || Date.now() >= Date.parse(job.expiresAt)) throw new DesignError('export_expired', 'Export has expired');
 return { ...common, state: 'ready', size: job.size, sha256: job.sha256, reviewSnapshotDigest: job.reviewSnapshotDigest, expiresAt: job.expiresAt, download: tickets.issue(origin, job.exportId, job.sha256, Date.now(), Date.parse(job.expiresAt)) };
}
