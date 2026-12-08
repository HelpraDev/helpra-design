import { z } from 'zod';
import { DesignError, hashSchema, idSchema, revisionSchema } from '../contracts/common.js';
import type { OperationInput } from '../contracts/operations.js';
import { hashBytes } from '../project/paths.js';

const prefix = 'source-context:1:';
const schema = z.strictObject({
 operation: z.literal('design_get_context'), detail: z.enum(['implementation', 'files']),
 workingCopyId: idSchema, contentRevision: revisionSchema, artboardId: idSchema.nullable(),
 pathsHash: hashSchema, read: z.enum(['refs', 'chunk', 'full']), visibilityVersion: z.number().int().positive().optional(),
 offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type SourceCursor = z.infer<typeof schema>;
export function contextScope(input: OperationInput<'design_get_context'>, visibilityVersion?: number): Omit<SourceCursor, 'offset'> {
 if (!input.contentRevision || input.detail !== 'files' && input.detail !== 'implementation') throw new DesignError('invalid_input', 'A pinned source context is required');
 return { operation: 'design_get_context', detail: input.detail, workingCopyId: input.workingCopyId, contentRevision: input.contentRevision, artboardId: input.artboardId ?? null, pathsHash: hashBytes(JSON.stringify(input.paths ?? null)), read: input.read ?? 'refs', visibilityVersion };
}
export function sourceCursor(scope: Omit<SourceCursor, 'offset'>, offset: number): string {
 return Buffer.from(prefix + JSON.stringify({ ...scope, offset })).toString('base64url');
}
export function sourceContinuation(input: OperationInput<'design_get_context'>): SourceCursor | undefined {
 if (!input.cursor) return undefined;
 try {
  const text = Buffer.from(input.cursor, 'base64url').toString('utf8');
  if (!text.startsWith(prefix)) throw new Error('Wrong cursor kind');
  const parsed = schema.parse(JSON.parse(text.slice(prefix.length)));
  if (sourceCursor(contextScope(input, parsed.visibilityVersion), parsed.offset) !== input.cursor) throw new Error('Cursor selectors differ');
  return parsed;
 } catch { throw new DesignError('invalid_input', 'Source cursor differs from the revision, artboard, paths or read mode'); }
}

const topologyCursorPrefix = 'topology:';
const topologyCursorSchema = z.strictObject({
  operation: z.literal('design_get_context'), detail: z.literal('topology'), workingCopyId: idSchema,
  contentRevision: revisionSchema, view: z.literal('compact').optional(), offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  visibilityVersion: z.number().int().positive().optional(),
  expiresAt: z.number().int().positive().optional(),
});
type TopologyCursor = z.infer<typeof topologyCursorSchema>;

export function encodeTopologyCursor(cursor: TopologyCursor): string {
  return Buffer.from(topologyCursorPrefix + JSON.stringify(topologyCursorSchema.parse(cursor))).toString('base64url');
}

export function topologyContinuation(cursor?: string): TopologyCursor | undefined {
  if (!cursor) return undefined;
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!text.startsWith(topologyCursorPrefix)) return undefined;
  try {
    const parsed = topologyCursorSchema.parse(JSON.parse(text.slice(topologyCursorPrefix.length)));
    if (encodeTopologyCursor(parsed) !== cursor) throw new Error('Noncanonical cursor');
    return parsed;
  } catch { throw new DesignError('invalid_input', 'Invalid topology cursor.'); }
}


export function matchesTopologyContinuation(cursor: string, workingCopyId: string, revision: string): boolean {
 try {
  const parsed = topologyContinuation(cursor);
  return parsed !== undefined && parsed.workingCopyId === workingCopyId && parsed.contentRevision === revision;
 } catch { return false; }
}
