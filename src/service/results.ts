import { previewGrantExpired } from '../contracts/preview-lease.js';
import { uiLibraryErrors } from '../contracts/system-ui-library.js';
import type { OperationActor } from '../contracts/operations.js';
import { isRejectedSubmission } from '../contracts/comment-submission.js';
import { DesignError, type OperationResult } from '../contracts/common.js';

export function failure(error: unknown): OperationResult<never> {
  if (error instanceof DesignError) return { ok: false, error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } };
  return { ok: false, error: { code: 'service_unavailable', message: 'The local service could not complete this operation.' } };
}

export function statusFor(code: string): number {
  if (code === previewGrantExpired) return 410;
  if (code === 'submission_deleted') return 410;
  if (code === 'original_capture_unavailable') return 404;
  if (isRejectedSubmission(code)) return 409;
  if (code === uiLibraryErrors.localForbidden || code === uiLibraryErrors.symlinkEscape) return 403;
  if (code === uiLibraryErrors.required || code === uiLibraryErrors.mismatch) return 422;
  if (code === uiLibraryErrors.unlinkRequired) return 409;
  if (code === 'resource_limit' || code === 'git_rate_limited') return 429;
  if (code === 'external_store_busy' || code === 'external_queue_full') return 503;
  if (code === 'git_import_budget') return 413;
  if (code === 'unauthorized') return 401;
  if (code === 'precondition_required') return 428;
  if (code === 'split_source_and_lifecycle') return 409;
  if (code === 'forbidden' || code === 'forbidden_path' || code === 'symlink_escape' || code === 'path_outside_root') return 403;
  if (/conflict|writer_busy|validation_stale/.test(code)) return 409;
  if (/not_found|not_registered|missing_reference|missing_design_system/.test(code)) return 404;
  if (/unavailable|build_failed/.test(code)) return 503;
  return 400;
}

/** Portable transport data never exposes a registered filesystem root. */
export function portable(name: string, value: unknown, actor?: OperationActor): unknown {
  const redactEntry = (entry: unknown): unknown => entry && typeof entry === 'object'
    ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'rootPath' && key !== 'gitRoot')) : entry;
  if (['design_open_project', 'design_clone_project', 'design_save_ui_state'].includes(name)) return redactEntry(value);
  if (name === 'design_list_projects' && value && typeof value === 'object' && 'projects' in value && Array.isArray(value.projects)) return { ...value, projects: value.projects.map(redactEntry) };
  if (actor?.kind === 'agent' && name === 'design_list_design_systems' && value && typeof value === 'object' && 'systems' in value && Array.isArray(value.systems)) {
    return { systems: value.systems.map(entry => {
      const portable = redactEntry(entry);
      if (!portable || typeof portable !== 'object') return portable;
      return Object.fromEntries(Object.entries(portable).filter(([key]) => !['remote', 'error'].includes(key)));
    }) };
  }
  return value;
}
