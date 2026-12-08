import { createHash } from 'node:crypto';
import type { Thread } from '../contracts/review.js';

type ListMember = Pick<Thread, 'id' | 'status' | 'threadVersion' | 'createdAt'>;

export function commentMembershipHashes(threads: readonly ListMember[], resolvedCount: number | undefined) {
  if (resolvedCount === undefined) return {};
  const ordered = threads.toSorted((a, b) => a.id.localeCompare(b.id));
  const hash = (data: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(data)).digest('hex')}`;
  return {
    resolvedCount,
    // Group and sort-key changes invalidate the boundaries of both lists.
    groupMembershipHash: hash(ordered.map(({ id, status, createdAt }) => [id, status === 'resolved', createdAt])),
    resolvedMembershipHash: hash(ordered.map(({ id, status, threadVersion }) => [id, status, threadVersion])),
  };
}
