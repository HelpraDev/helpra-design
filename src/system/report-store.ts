import { DesignError, idSchema } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import { validationReportSchema, type ValidationReport } from '../contracts/system.js';
export { VALIDATION_CHECK_NAMES, validationReportSchema } from '../contracts/system.js';
import { readProjectBytes } from '../project/paths.js';
import { isDeepStrictEqual } from 'node:util';
import { ReviewStore } from '../review/storage.js';

export class ValidationStore {
  private readonly review: ReviewStore;
  constructor(private readonly workspace: WorkspaceService) { this.review = new ReviewStore(workspace); }
  /** Draft cleanup checks for durable review evidence under this same lease. */
  async save(workingCopyId: string, prepare: () => ValidationReport | Promise<ValidationReport>, expected?: ValidationReport): Promise<ValidationReport> {
    return this.review.locked(workingCopyId, 'review-mutations', async () => {
      const parsed = validationReportSchema.safeParse(await prepare());
      if (!parsed.success) throw new DesignError('invalid_input', 'Invalid internal validation report', parsed.error.issues);
      const report = parsed.data;
      if (report.workingCopyId !== workingCopyId) throw new DesignError('invalid_input', 'Validation belongs to another working copy');
      if (expected && !isDeepStrictEqual(await this.get(workingCopyId, report.id), expected)) throw new DesignError('validation_stale', 'Validation changed while evidence was prepared');
      await this.workspace.getSnapshot(workingCopyId, report.contentRevision);
      await this.workspace.writeMetadata(workingCopyId, `.system/review/validation/${report.id}.json`, `${JSON.stringify(report, null, 2)}\n`);
      return report;
    });
  }
  async put(report: ValidationReport, expected?: ValidationReport): Promise<void> {
    await this.save(report.workingCopyId, () => report, expected);
  }
  async get(workingCopyId: string, id: string): Promise<ValidationReport> {
    if (!idSchema.safeParse(id).success) throw new DesignError('invalid_input', 'Invalid validation ID');
    const context = await this.workspace.getProject(workingCopyId);
    let json: unknown;
    try { json = JSON.parse((await readProjectBytes(context.rootPath, `.system/review/validation/${id}.json`, true)).toString('utf8')); }
    catch (error) {
      if (error instanceof DesignError) throw error;
      throw new DesignError('missing_reference', 'Validation report is unavailable');
    }
    const parsed = validationReportSchema.safeParse(json);
    if (!parsed.success || parsed.data.id !== id || parsed.data.workingCopyId !== workingCopyId) throw new DesignError('validation_incomplete', 'Validation receipt is invalid or does not match its identity');
    return parsed.data;
  }
}
