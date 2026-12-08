import { systemBrowserResultSchema } from '../contracts/system-browser.schemas.js';
import type { OperationResult } from '../contracts/common.js';
import { z } from 'zod';
import { isRejectedSubmission, rejectedSubmissionMessage, submissionClockAhead, submissionClockDetails, submissionRejectionDetails } from '../contracts/comment-submission.js';
import { INSPECTION_OBSERVATION_CHANGED_MESSAGE } from './inspect-page.js';
const hostKeys = new Set(['rootPath', 'gitRoot', 'stack', 'cause', 'stderr', 'stdout']);
const rawDiagnosticKeys = new Set(['details', 'reason', 'command']);
const hostPath = /(?:^|[\s('":])(?:\/(?!\/)[A-Za-z0-9_.-]+\/|[A-Za-z]:[\\/])/;
/** Keep source text and ordinary diagnostics; omit raw host failure metadata. */
function sanitize(value: unknown, diagnostic = false): unknown {
 if (Array.isArray(value)) return value.map(item => sanitize(item, diagnostic));
 if (!value || typeof value !== 'object') return value;
 const entry = value as Record<string, unknown>;
 return Object.fromEntries(Object.entries(entry).filter(([key]) => !hostKeys.has(key) && !(diagnostic && rawDiagnosticKeys.has(key))).map(([key, item]) => {
  if (['message', 'reason'].includes(key) && typeof item === 'string' && (hostPath.test(item) || /Bearer\s+\S+/i.test(item))) return [key, 'Host diagnostic details were redacted.'];
  if (key === 'path' && typeof item === 'string' && (/^(?:\/|[A-Za-z]:[\\/])/.test(item) || item.split('/').includes('..'))) return [key, '[redacted]'];
  return [key, sanitize(item, diagnostic || key === 'warnings' || key === 'diagnostics')];
 }));
}
export function externalResult<T>(result: OperationResult<T>): OperationResult<T> {
 if (!result.ok && isRejectedSubmission(result.error.code)) {
  const { code } = result.error;
  const details = submissionRejectionDetails(result.error.details);
  return { ok: false, error: { code, message: rejectedSubmissionMessage[code], ...(details && { details }) } };
 }
 if (!result.ok && result.error.code === submissionClockAhead) {
  const details = submissionClockDetails(result.error.details);
  return { ok: false, error: { code: submissionClockAhead, message: 'Comment submission timestamp is ahead of the server clock', ...(details && { details }) } };
 }
 if (!result.ok && result.error.code === 'invalid_input') {
  const details = result.error.details && typeof result.error.details === 'object'
   ? Object.fromEntries(Object.entries(result.error.details).filter(([key]) => ['field', 'reason', 'expected', 'allowedKeys', 'issues'].includes(key))) : {};
  const message = typeof details.field === 'string' || result.error.message === INSPECTION_OBSERVATION_CHANGED_MESSAGE
   ? result.error.message : 'Invalid design operation input';
  const clean = sanitize({ message, details: { field: '$', reason: message, expected: 'an input matching the operation schema', ...details } });
  return { ok: false, error: { code: 'invalid_input', ...z.object({ message: z.string(), details: z.unknown() }).parse(clean) } };
 }
 if (!result.ok && result.error.code === 'thread_conflict' && result.error.details && typeof result.error.details === 'object' && 'currentThread' in result.error.details) {
  return { ok: false, error: { code: 'thread_conflict', message: 'Design operation failed (thread_conflict).', details: { currentThread: sanitize((result.error.details as { currentThread: unknown }).currentThread) } } };
 }
 if (!result.ok) return { ok: false, error: { code: result.error.code, message: `Design operation failed (${result.error.code.replace(/[^a-zA-Z0-9_-]/g, '')}).`, ...(result.error.code === 'resource_limit' ? { details: { retryable: true } } : {}) } };
 // A strict browser DTO contains portable metadata and intentional saved source JSON/text.
 // Preserve authored JSON keys/values just as file contents, rather than treating them as host diagnostics.
 if (result.data && typeof result.data === 'object' && 'browser' in result.data && 'systemDigest' in result.data) {
  const browser = systemBrowserResultSchema.safeParse(result.data);
  if (browser.success) return { ok: true, data: browser.data as T };
 }
 return { ok: true, data: sanitize(result.data) as T };
}
