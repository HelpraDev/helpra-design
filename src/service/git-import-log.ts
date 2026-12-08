import type { IncomingMessage } from 'node:http';
import { gitImportPath, gitImportSystemRequired, gitlabTokenScopeRequired, gitSyncErrorSchema } from '../contracts/external-integrations.js';

// Only fixed diagnostic identifiers go to stderr. Request data, exception text
// and Git output may contain credentials or private repository contents.
const importErrors = new Set<string>([
  ...gitSyncErrorSchema.options, gitlabTokenScopeRequired.code, gitImportSystemRequired.code, 'git_binding_overlap_conflict', 'integration_conflict',
  'project_name_conflict', 'source_conflict', 'operation_conflict', 'missing_design_system', 'missing_reference',
  'duplicate_id', 'invalid_input', 'unsupported_schema_version', 'forbidden_path', 'symlink_escape', 'path_outside_root',
  'external_store_busy', 'external_queue_full', 'unauthorized', 'forbidden', 'resource_limit', 'service_unavailable',
]);
const systemErrors = new Set(['EACCES', 'EPERM', 'ENOENT', 'EEXIST', 'ENOSPC', 'EROFS', 'ENAMETOOLONG', 'ERR_SQLITE_ERROR']);

export function logGitImportFailure(request: Pick<IncomingMessage, 'method' | 'url'>, status: number, code: string, error: unknown): void {
  if (request.method !== 'POST' || request.url?.split('?', 1)[0] !== gitImportPath) return;
  const cause = error instanceof Error && 'code' in error && typeof error.code === 'string' && systemErrors.has(error.code)
    ? error.code : undefined;
  console.error(JSON.stringify({ event: 'git_import_failed', status, code: importErrors.has(code) ? code : 'other', cause }));
}
