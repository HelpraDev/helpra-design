import { expect, it } from 'vitest';
import type { GitStatusEvent } from '../../src/contracts/external-editor-events.js';
import { GitStatusFrames } from '../../src/ui/git-status-frames.js';

function status(targetId: string, version: number, seq?: number): GitStatusEvent {
  return { type: 'git-sync-state', target: 'system', targetId, seq,
    view: { status: 'synced', version, lastCheckedAt: 0, lastSyncedAt: 0, lastErrorCode: null } };
}

it('publishes only complete generations and keeps newer updates when snapshot and deltas arrive out of order', () => {
  const reader = new GitStatusFrames();
  const frame = (seq: number, index: number, item: GitStatusEvent) => ({
    type: 'git-sync-snapshot-frame', seq, index, count: 2, statuses: [item],
  });
  expect(reader.receive(frame(4, 0, status('old', 1)))).toBeUndefined();
  expect(reader.receive(frame(10, 1, status('second', 1)))).toBeUndefined();
  const latest = status('first', 3, 13);
  expect(reader.receive(latest)).toBeUndefined();
  expect(reader.receive(frame(4, 1, status('other-old', 2)))).toBeUndefined();
  expect(reader.receive(status('first', 2, 12))).toBeUndefined();
  expect(reader.receive(frame(10, 0, status('first', 1)))).toEqual({
    type: 'git-sync-snapshot', seq: 10, statuses: [status('second', 1), latest],
  });
  expect(reader.receive(frame(10, 1, status('second', 1)))).toBeUndefined();
  expect(reader.receive(status('first', 1, 9))).toBeUndefined();
  expect(reader.receive(status('first', 2, 12))).toBeUndefined();
  const now = status('first', 4, 14);
  expect(reader.receive(now)).toEqual(now);
});
