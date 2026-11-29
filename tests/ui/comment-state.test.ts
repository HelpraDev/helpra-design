import { describe, expect, test } from "vitest";
import type { Thread } from "../../src/contracts/review.js";
import type { Comments } from "../../src/ui/models.js";
import {
  applyOptimisticThread,
  mergeCommentsSnapshot,
} from "../../src/ui/commentState.js";

const REVISION =
  "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_REVISION =
  "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    schemaVersion: 1,
    id: "thread-new",
    projectId: "proj-1",
    target: {
      projectId: "proj-1",
      artboardId: "artboard-1",
      kind: "node",
      nodeId: "btn-primary",
      rect: { x: 10, y: 20, width: 120, height: 40 },
    },
    changeScope: { kind: "artboard", artboardId: "artboard-1" },
    threadVersion: 1,
    status: "open",
    messages: [
      {
        id: "msg-1",
        author: "human",
        body: "Проверьте отступ",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    observed: {
      contentRevision: REVISION,
      renderId: "render-11111111-1111-1111-1111-111111111111",
      theme: "light",
      viewport: { width: 1440, height: 900 },
      scenario: "default",
      scroll: { x: 0, y: 0 },
    },
    ...overrides,
  };
}

function makeComments(
  threads: Comments["threads"] = [],
  overrides: Partial<Comments> = {},
): Comments {
  return {
    projectId: "proj-1",
    workingCopyId: "wc-1",
    contentRevision: REVISION,
    threads,
    coverage: { complete: true, known: 1, unknown: 0, warnings: [] },
    warnings: [],
    ...overrides,
  };
}

describe("optimistic comment pin state", () => {
  test("appends a newly created thread with an exact optimistic anchorStatus", () => {
    const existing = makeThread({ id: "thread-existing" });
    const previous = makeComments([
      {
        thread: existing,
        anchorStatus: {
          status: "exact",
          anchor: existing.target,
          renderId: existing.observed.renderId,
          rect: existing.target.rect,
        },
      },
    ]);
    const created = makeThread({
      id: "thread-created",
      target: {
        projectId: "proj-1",
        artboardId: "artboard-1",
        kind: "region",
        rect: { x: 40, y: 50, width: 80, height: 32 },
      },
    });

    const next = applyOptimisticThread(previous, created, "wc-1", REVISION);
    expect(next?.threads).toHaveLength(2);
    expect(next?.threads[1]).toEqual({
      thread: created,
      anchorStatus: {
        status: "exact",
        anchor: created.target,
        renderId: created.observed.renderId,
        rect: { x: 40, y: 50, width: 80, height: 32 },
      },
    });
  });

  test("omits rect on optimistic anchorStatus when target has no rect and updates existing versions in place", () => {
    const initial = makeThread({
      id: "thread-node",
      target: {
        projectId: "proj-1",
        artboardId: "artboard-1",
        kind: "node",
        nodeId: "btn-primary",
      },
    });
    const inserted = applyOptimisticThread(
      makeComments([]),
      initial,
      "wc-1",
      REVISION,
    );
    expect(inserted?.threads[0]?.anchorStatus).toEqual({
      status: "exact",
      anchor: initial.target,
      renderId: initial.observed.renderId,
    });
    expect("rect" in (inserted?.threads[0]?.anchorStatus ?? {})).toBe(false);

    const updated = makeThread({
      ...initial,
      threadVersion: 2,
      status: "resolved",
    });
    const afterUpdate = applyOptimisticThread(
      inserted,
      updated,
      "wc-1",
      REVISION,
    );
    expect(afterUpdate?.threads).toHaveLength(1);
    expect(afterUpdate?.threads[0]?.thread.threadVersion).toBe(2);
    expect(afterUpdate?.threads[0]?.thread.status).toBe("resolved");
  });

  test("creates a revision-scoped optimistic snapshot when previous is null or from an older revision, and ignores cross-revision threads", () => {
    const thread = makeThread();
    const fromNull = applyOptimisticThread(null, thread, "wc-1", REVISION);
    expect(fromNull).toMatchObject({
      projectId: thread.projectId,
      workingCopyId: "wc-1",
      contentRevision: REVISION,
      threads: [
        {
          thread,
          anchorStatus: {
            status: "exact",
            anchor: thread.target,
            renderId: thread.observed.renderId,
            rect: thread.target.rect,
          },
        },
      ],
    });

    const wrongCopy = makeComments([], { workingCopyId: "wc-other" });
    const replacedCopy = applyOptimisticThread(wrongCopy, thread, "wc-1", REVISION);
    expect(replacedCopy?.workingCopyId).toBe("wc-1");
    expect(replacedCopy?.threads).toHaveLength(1);

    const oldRevisionComments = makeComments([], { contentRevision: OTHER_REVISION });
    const replacedRevision = applyOptimisticThread(
      oldRevisionComments,
      thread,
      "wc-1",
      REVISION,
    );
    expect(replacedRevision?.contentRevision).toBe(REVISION);
    expect(replacedRevision?.threads).toHaveLength(1);

    // A thread observed on an older revision must never synthesize an exact pin on a newer revision.
    const staleThread = makeThread({
      id: "thread-stale",
      observed: { ...thread.observed, contentRevision: OTHER_REVISION },
    });
    expect(applyOptimisticThread(null, staleThread, "wc-1", REVISION)).toBeNull();
    const currentRevisionList = makeComments([]);
    expect(
      applyOptimisticThread(currentRevisionList, staleThread, "wc-1", REVISION),
    ).toBe(currentRevisionList);
  });

  test("preserves newly-added optimistic threads across in-flight snapshots until observed by the server", () => {
    const created = makeThread({ id: "thread-optimistic" });
    const previous = applyOptimisticThread(
      makeComments([]),
      created,
      "wc-1",
      REVISION,
    );
    const optimisticIds = new Set([created.id]);

    // Stale in-flight snapshot does not include created yet -> keep optimistic pin!
    const mergedBefore = mergeCommentsSnapshot(
      previous,
      makeComments([]),
      optimisticIds,
    );
    expect(mergedBefore.threads.map(({ thread }) => thread.id)).toEqual([
      created.id,
    ]);

    // Authoritative snapshot includes created -> replace with server anchorStatus without duplicates.
    const serverAnchorStatus = {
      status: "candidate" as const,
      anchor: created.target,
      renderId: created.observed.renderId,
      reason: "resolved from server",
    };
    const mergedAfter = mergeCommentsSnapshot(
      mergedBefore,
      makeComments([{ thread: created, anchorStatus: serverAnchorStatus }]),
      optimisticIds,
    );
    expect(mergedAfter.threads).toHaveLength(1);
    expect(mergedAfter.threads[0]?.anchorStatus).toEqual(serverAnchorStatus);

    // Revision change never carries stale optimistic entries across revisions.
    const nextRevision = mergeCommentsSnapshot(
      mergedBefore,
      makeComments([], { contentRevision: OTHER_REVISION }),
      optimisticIds,
    );
    expect(nextRevision.threads).toEqual([]);
  });
});
