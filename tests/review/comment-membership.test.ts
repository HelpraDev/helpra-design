import { expect, test } from 'vitest';
import { commentMembershipHashes } from '../../src/review/comment-membership.js';

test('a reply changes version evidence without changing either pagination group', () => {
  const open = { id: 'open', status: 'open', threadVersion: 1, createdAt: '2026-01-01T00:00:00.000Z' } as const;
  const addressed = { ...open, id: 'addressed', status: 'addressed' as const };
  const closed = { ...open, id: 'closed', status: 'resolved' as const };
  const first = commentMembershipHashes([open, addressed, closed], 1);
  const replied = commentMembershipHashes([
    closed, { ...addressed, status: 'open', threadVersion: 2 }, { ...open, threadVersion: 2 },
  ], 1);
  expect(replied.groupMembershipHash).toBe(first.groupMembershipHash);
  expect(replied.resolvedMembershipHash).not.toBe(first.resolvedMembershipHash);

  const moved = commentMembershipHashes([open, addressed, { ...closed, status: 'open', threadVersion: 2 }], 0);
  expect(moved.groupMembershipHash).not.toBe(first.groupMembershipHash);
  const reordered = commentMembershipHashes([{ ...open, createdAt: '2026-01-02T00:00:00.000Z' }, addressed, closed], 1);
  expect(reordered.groupMembershipHash).not.toBe(first.groupMembershipHash);
});
