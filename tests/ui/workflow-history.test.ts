import { expect, test } from 'vitest';
import { projectEventSchema } from '../../src/contracts/project-events.js';
import { historyFilters, historyObjectName, originalLocation } from '../../src/ui/workflow/workflowHistory.js';
import { readWorkflowPages } from '../../src/ui/workflow/useWorkflowPages.js';

test('scopes the history to the selected artboard, retaining the selected action filter', () => {
  expect(historyFilters('lifecycleEvents', 'selected', 'artboard-first')).toEqual({
    entityKind: 'artboard', entityId: 'artboard-first', actions: ['entity_deleted', 'entity_restored'],
  });
  expect(historyFilters('', 'selected', '')).toEqual({ actions: undefined, entityKind: undefined });
  expect(historyFilters('statusEvents', 'page', '')).toEqual({
    entityKind: 'page', actions: ['artboard_status_changed', 'approval_note_changed'],
  });
});

test('displays the original parent on either side of a lifecycle event and uses a neutral label for a hidden object', () => {
  const removed = projectEventSchema.parse({
    seq: 2, eventId: 'deleted', workingCopyId: 'copy', entityKind: 'artboard', entityId: 'hidden',
    action: 'entity_deleted', actorId: null, actorDisplay: 'Designer', actorKind: 'human', channel: 'http',
    credentialId: null, at: '2026-11-01T12:00:00Z', operationId: 'delete', correlationId: null, contentRevision: null,
    from: { parentId: 'original-page', parentIndex: 3 }, to: null,
  });
  expect(originalLocation(removed)).toEqual({ parentId: 'original-page', parentIndex: 3 });
  expect(originalLocation({ ...removed, action: 'entity_restored', from: null, to: removed.from })).toEqual(removed.from);
  expect(historyObjectName(removed, new Map(), 'Example project', () => 'Artboard')).toBe('Artboard · hidden');
  expect(historyObjectName(removed, new Map([['hidden', 'Restored design']]), 'Example project', () => 'Artboard')).toBe('Restored design');
});

test('refreshes the number of loaded pages using the new snapshot cursors', async () => {
  const calls: (string | undefined)[] = [];
  const signal = new AbortController().signal;
  const result = await readWorkflowPages<number, { items: number[]; nextCursor?: string }>((readSignal, cursor) => {
    expect(readSignal).toBe(signal);
    calls.push(cursor);
    return Promise.resolve(cursor ? { items: [4, 3], nextCursor: 'fourth' } : { items: [6, 5], nextCursor: 'second' });
  }, 2, signal);
  expect(calls).toEqual([undefined, 'second']);
  expect(result).toEqual({ items: [6, 5, 4, 3], last: { items: [4, 3], nextCursor: 'fourth' }, pageCount: 2 });
});
