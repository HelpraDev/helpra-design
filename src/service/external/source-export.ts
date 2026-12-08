import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import type { operationSchemas } from '../../contracts/operations.js';
import { legacyExportIdSchema } from '../../contracts/source-export.schemas.js';
import { downloadSourceExport } from '../../source-export/download.js';
import { SourceExportDownloads } from '../../source-export/downloads.js';
import type { SourceExportJob } from '../../source-export/job-store.js';
import type { SourceExportManager } from '../../source-export/manager.js';
import { sourceExportResult } from '../../source-export/result.js';
import { SourceExportTickets } from '../../source-export/tickets.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import type { ExternalGrants, GrantScope } from './grants.js';
import { noteExternalHttpFailure } from './http-diagnostics.js';
import { unavailableTarget } from './policy.js';
import type { Revocation } from './revocation.js';
import type { ExternalStore } from './store.js';
import type { Subject } from './subjects.js';

export class ExternalSourceExports {
  private readonly tickets = new SourceExportTickets();
  private readonly downloads: SourceExportDownloads;
  constructor(workspace: ProjectWorkspace, private readonly origin: string, private readonly store: ExternalStore,
    private readonly grants: ExternalGrants, private readonly manager: SourceExportManager, private readonly revocation: Revocation) {
    this.downloads = new SourceExportDownloads(workspace, manager);
  }

  async prepare(input: z.output<typeof operationSchemas.design_prepare_source_export>, scope: GrantScope) {
    const requestId = createHash('sha256').update(JSON.stringify([scope.subject.userId, scope.subject.credentialId,
      input.workingCopyId, input.requestId])).digest('hex');
    const job = await this.manager.prepare({ ...input, requestId });
    await this.grants.save([this.jobAccess(scope, job.exportId, input.requestId).grant]);
    return this.result(job, scope, input.requestId);
  }

  async status(input: z.output<typeof operationSchemas.design_get_source_export>, scope: GrantScope) {
    if (legacyExportIdSchema.safeParse(input.exportId).success) throw unavailableTarget();
    const access = await this.grants.resolve(this.jobAccess(scope, input.exportId).ref.id, scope.subject, 'export-job');
    const job = await this.manager.get(input.workingCopyId, input.exportId);
    return this.result(job, scope, access.revision);
  }

  private jobAccess(scope: GrantScope, exportId: string, requestId = '') {
    return this.grants.resource({ ...scope, action: 'design_prepare_source_export' }, exportId, requestId, 'export-job', 12 * 60 * 60_000);
  }

  private async result(job: SourceExportJob, scope: GrantScope, requestId: string) {
    const result = sourceExportResult(job, this.tickets, this.origin);
    if (result.state !== 'ready' || 'kind' in result) return { ...result, requestId };
    const duration = Math.min(3 * 60_000, Date.parse(result.expiresAt) - Date.now());
    const grant = this.grants.entry(scope, 'download', result.exportId, result.contentRevision, duration);
    await this.grants.save([grant.grant]);
    return { ...result, requestId, download: { url: `${this.origin}/api/source-exports/${result.exportId}/external-${grant.token}`,
      expiresAt: new Date(grant.grant.expiresAt).toISOString() } };
  }

  async download(request: IncomingMessage, response: ServerResponse, exportId: string, id: string, subject: Subject): Promise<void> {
    const grant = await this.grants.resolve(id, subject, 'download');
    if (grant.resourceId !== exportId) throw unavailableTarget();
    const job = await this.downloads.read(exportId);
    if (request.method === 'GET' && !await this.store.access({ action: 'consumeGrant', digest: grant.digest })) throw unavailableTarget();
    const ticket = this.tickets.issue(this.origin, exportId, job.sha256, Date.now(), Date.parse(job.expiresAt));
    const token = new URL(ticket.url).pathname.split('/').at(-1) ?? '';
    const check = async () => { await this.grants.check(grant); };
    await downloadSourceExport(request, response, exportId, token, this.downloads, this.tickets, {
      check,
      trackDownload: () => this.revocation.track(check, () => response.destroy()),
      onCapacityExceeded: () => noteExternalHttpFailure('export_busy'),
    });
  }

  activeIds(): ReadonlySet<string> { return this.downloads.activeIds(); }
}
