import { z } from 'zod';
import { DesignError, idSchema } from './common.js';
import { matchesCommentStatus, type CommentQuery, type Thread } from './review.js';

const cursorSchema = z.strictObject({
  fingerprint: z.string(),
  after: idSchema,
  createdAt: z.iso.datetime().optional(),
});

export function commentQueryKey({ workingCopyId, artboardId, pageId, status, threadId, canvasId, order }: CommentQuery): string {
  return JSON.stringify([
    workingCopyId, artboardId, pageId, status, ...(threadId ? [threadId] : []), ...(canvasId ? [{ canvasId }] : []),
    ...(order ? [{ order }] : []),
  ]);
}

function cursorPosition(cursor: string, fingerprint: string) {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))));
    if (parsed.success && parsed.data.fingerprint === fingerprint) return parsed.data;
  } catch { /* Invalid cursors are client errors. */ }
  throw new DesignError('invalid_input', 'Comment cursor does not match this query');
}

export function commentListPage(input: CommentQuery, threads: readonly Thread[], fingerprint: string,
  options: { unpaginatedByDefault?: boolean; stableCursor?: boolean } = {}) {
  const grouped = input.status === 'active' || input.status === 'resolved';
  const stableCursor = grouped || options.stableCursor;
  const unpaginated = options.unpaginatedByDefault && input.limit === undefined && input.cursor === undefined;
  const compare = (a: Pick<Thread, 'createdAt' | 'id'>, b: Pick<Thread, 'createdAt' | 'id'>) =>
    (input.order === 'newest' ? -1 : 1) * (a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const filtered = threads.filter(thread => matchesCommentStatus(thread, input.status));
  if (!unpaginated || input.order) filtered.sort(compare);
  const after = input.cursor ? cursorPosition(input.cursor, fingerprint) : undefined;
  let offset = 0;
  if (after) {
    if (stableCursor && after.createdAt) {
      // A thread may change status or disappear between pages. Its sort key still locates the boundary.
      const boundary = { createdAt: after.createdAt, id: after.after };
      const next = filtered.findIndex(thread => compare(thread, boundary) > 0);
      offset = next < 0 ? filtered.length : next;
    } else {
      offset = filtered.findIndex(thread => thread.id === after.after) + 1;
      if (offset === 0) throw new DesignError('invalid_input', 'Comment cursor is no longer present');
    }
  }
  const page = unpaginated ? filtered : filtered.slice(offset, offset + (input.limit ?? 50));
  const last = page.at(-1);
  const nextCursor = last && offset + page.length < filtered.length ? btoa(JSON.stringify({
    fingerprint, after: last.id, ...(stableCursor ? { createdAt: last.createdAt } : {}),
  })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') : undefined;
  return {
    page, total: filtered.length, nextCursor,
    resolvedCount: input.status === 'active' ? threads.length - filtered.length
      : input.status === 'resolved' ? filtered.length : undefined,
  };
}
