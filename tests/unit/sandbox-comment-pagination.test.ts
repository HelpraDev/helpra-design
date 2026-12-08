import { expect, test, vi } from 'vitest';
import { commentOperations } from '../../src/sandbox/commentOperations.js';
import { SandboxState } from '../../src/sandbox/SandboxState.js';

function sandboxDiscussions() {
  const state = new SandboxState();
  const comments = commentOperations(state);
  const { workingCopyId, projectId, contentRevision } = state.scope;
  function create(offset: number) {
    vi.setSystemTime(new Date(Date.UTC(2025, 0, 1, 0, 0, offset)));
    return comments.design_create_comment({
      workingCopyId, body: 'Archived sandbox discussion',
      target: { kind: 'region', projectId, artboardId: 'landing', rect: { x: 1, y: 1, width: 20, height: 20 } },
      observed: { contentRevision, renderId: 'render-test', theme: 'light',
        viewport: { width: 1440, height: 900 }, scenario: 'default', scroll: { x: 0, y: 0 } },
    });
  }
  const resolve = (thread: ReturnType<typeof create>) => comments.design_set_comment_status({
      workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, status: 'resolved',
  });
  return { comments, workingCopyId, create, resolve };
}

test.each(['reopen', 'delete'] as const)('continues the sandbox archive after a boundary %s', action => {
  const { comments, workingCopyId, create, resolve } = sandboxDiscussions();
  vi.useFakeTimers();
  try {
    const older = resolve(create(1));
    const boundary = resolve(create(2));
    const query = { workingCopyId, status: 'resolved', order: 'newest', limit: 1 };
    const first = comments.design_list_comments(query);
    expect(first.threads.map(item => item.thread.id)).toEqual([boundary.id]);
    expect(first.nextCursor).toBeDefined();
    const change = { workingCopyId, threadId: boundary.id, expectedThreadVersion: boundary.threadVersion };
    if (action === 'reopen') comments.design_set_comment_status({ ...change, status: 'open' });
    else comments.design_delete_comment(change);

    const next = comments.design_list_comments({ ...query, cursor: first.nextCursor });
    expect(next.threads.map(item => item.thread.id)).toEqual([older.id]);
    expect(next.nextCursor).toBeUndefined();
    expect(next.resolvedCount).toBe(1);
    expect(() => comments.design_list_comments({ ...query, status: 'active', cursor: first.nextCursor }))
      .toThrow(expect.objectContaining({ code: 'invalid_input' }));
  } finally {
    vi.useRealTimers();
  }
});

test('keeps the sandbox list unpaginated by default and supports cursor-only continuation', () => {
  const { comments, workingCopyId, create, resolve } = sandboxDiscussions();
  vi.useFakeTimers();
  try {
    const inserted = Array.from({ length: 51 }, (_, index) => create(Math.floor(index / 2)));
    const boundary = inserted.at(-1)!;
    resolve(inserted[0]!);

    const legacy = comments.design_list_comments({ workingCopyId });
    expect(legacy.threads.map(({ thread }) => thread.id)).toEqual(inserted.map(({ id }) => id));
    expect(legacy.nextCursor).toBeUndefined();
    expect(legacy.coverage.known).toBe(51);

    const query = { workingCopyId, order: 'newest' };
    const first = comments.design_list_comments({ ...query, limit: 1 });
    expect(first.threads.map(({ thread }) => thread.id)).toEqual([boundary.id]);
    expect(first.nextCursor).toBeDefined();
    comments.design_delete_comment({ workingCopyId, threadId: boundary.id, expectedThreadVersion: boundary.threadVersion });
    const next = comments.design_list_comments({ ...query, cursor: first.nextCursor });
    expect(next.threads.map(({ thread }) => thread.id).sort()).toEqual(inserted.slice(0, -1).map(({ id }) => id).sort());
    expect(next.nextCursor).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
