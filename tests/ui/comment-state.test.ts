import { describe, expect, test } from "vitest";
import type { Thread } from "../../src/contracts/review.js";
import type { Comments } from "../../src/ui/models.js";
import { acceptActiveComments, acceptResolvedComments, acceptTargetedComment, decideCommentAbsence,
  shouldRevalidateSelectedComment } from "../../src/ui/commentListState.js";
import { changeResolvedCount, countFromCommentPage, linkedLookupNeedsRecount, recordResolvedMembershipChange, retainResolvedCount,
  type ResolvedMembership } from "../../src/ui/resolvedCommentCount.js";
import {
  accumulateCommentPage,
  applyOptimisticThread,
  canOpenCreatedComment,
  forgetCommentVersion,
  isCommentPlacementActive,
  mergeCommentEntry,
  mergeCommentsSnapshot,
  normalizeCommentPage,
  optimisticCommentEntry,
  removedReplyDrafts,
  showCommentOverlay,
  type CommentPresentation,
} from "../../src/ui/commentState.js";

const REVISION =
  "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_REVISION =
  "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("canvas comment overlay visibility", () => {
  test.each(["resolved", "addressed"] as const)("shows a %s thread only during hover or selection", (status) => {
    const thread = { id: "thread-closed", status };
    expect(showCommentOverlay(thread, true, "", null)).toBe(false);
    expect(showCommentOverlay(thread, true, "another-thread", "another-thread")).toBe(false);
    expect(showCommentOverlay(thread, false, "", thread.id)).toBe(true);
    expect(showCommentOverlay(thread, false, thread.id, null)).toBe(true);
  });

  test("keeps open threads visible in their existing modes or when selected", () => {
    const thread = { id: "thread-open", status: "open" } as const;
    expect(showCommentOverlay(thread, true, "", null)).toBe(true);
    expect(showCommentOverlay(thread, false, "", thread.id)).toBe(false);
    expect(showCommentOverlay(thread, false, thread.id, null)).toBe(true);
  });
});

describe("canvas comment placement", () => {
  const tools = { pan: false, region: false, drawing: false, artboardPlacement: false };

  test("only shows placement active when comment gestures own the canvas", () => {
    expect(isCommentPlacementActive("comment", tools)).toBe(true);
    expect(isCommentPlacementActive("inspect", tools)).toBe(false);
    expect(isCommentPlacementActive("view", tools)).toBe(false);
    for (const tool of ["pan", "region", "drawing", "artboardPlacement"] as const) {
      expect(isCommentPlacementActive("comment", { ...tools, [tool]: true })).toBe(false);
    }
  });
});

describe("opening an acknowledged comment", () => {
  const submitted = {
    generation: 4, visible: true, canvasId: "canvas-1", pageId: "page-1", tool: "comment", draftId: "draft-1", threadId: "",
  } satisfies CommentPresentation & { generation: number };

  test("opens when the submitting draft closes or when its save resolves in the same render", () => {
    expect(canOpenCreatedComment(submitted, { ...submitted, draftId: undefined })).toBe(true);
    expect(canOpenCreatedComment(submitted, submitted)).toBe(true);
    const drawing = { ...submitted, tool: "drawing", draftId: undefined } as const;
    expect(canOpenCreatedComment(drawing, drawing)).toBe(true);
  });

  test.each<Partial<CommentPresentation>>([
    { visible: false }, { canvasId: "canvas-2" }, { pageId: "page-2" }, { tool: null },
    { tool: "drawing" }, { draftId: "draft-2" }, { threadId: "thread-2" },
  ])("does not replace a newer editor context (%j)", change => {
    expect(canOpenCreatedComment(submitted, { ...submitted, ...change })).toBe(false);
  });

  test("does not reopen after returning to an identical page, tool and selection", () => {
    expect(canOpenCreatedComment(submitted, { ...submitted, draftId: undefined, generation: 6 })).toBe(false);
    const drawing = { ...submitted, tool: "drawing", draftId: undefined } as const;
    expect(canOpenCreatedComment(drawing, { ...drawing, generation: 6 })).toBe(false);
  });
});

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

test("checks the archive count against the mutations observed since each page was requested", () => {
  const empty = makeComments([], { resolvedCount: 0 });
  const nonempty = makeComments([], { resolvedCount: 1 });
  const afterReopen: ResolvedMembership = {
    generation: 3, lastPossibleIncrease: 2, lastUnverifiableChange: 0,
    changes: new Map([["reopened", { generation: 3, threadVersion: 2 }]]),
  };
  expect(retainResolvedCount(empty, 2, afterReopen)).toBe(false);
  expect(retainResolvedCount(nonempty, 2, afterReopen)).toBe(true);
  expect(retainResolvedCount(nonempty, 3, afterReopen)).toBe(false);
  expect(retainResolvedCount(empty, 2, { ...afterReopen, lastPossibleIncrease: 3 })).toBe(true);
});

test("an older request confirms the archive count if its page includes every changed thread version", () => {
  const membership: ResolvedMembership = {
    generation: 0, lastPossibleIncrease: 0, lastUnverifiableChange: 0, changes: new Map(),
  };
  const reopened = makeThread({ id: "reopened", status: "open", threadVersion: 3 });
  const closed = makeThread({ id: "closed", status: "resolved", threadVersion: 2 });
  recordResolvedMembershipChange(membership, false, reopened);
  recordResolvedMembershipChange(membership, true, closed);
  const page = (threads: Thread[]) => makeComments(threads.map(optimisticCommentEntry), { resolvedCount: 1 });
  expect(retainResolvedCount(page([reopened]), 0, membership)).toBe(true);
  expect(retainResolvedCount(page([{ ...reopened, threadVersion: 2 }, closed]), 0, membership)).toBe(true);
  expect(retainResolvedCount(page([closed]), 1, membership)).toBe(false);
  expect(retainResolvedCount(page([reopened, closed]), 0, membership)).toBe(false);
  expect(retainResolvedCount(page([{ ...reopened, threadVersion: 4 }, closed]), 0, membership)).toBe(false);
  recordResolvedMembershipChange(membership, false);
  expect(retainResolvedCount(page([reopened, closed]), 0, membership)).toBe(true);
});

test("a deep link rechecks a row found on an earlier page when the final active page omits it", () => {
  const selected = optimisticCommentEntry(makeThread({ id: "selected" }));
  const received = new Map([[selected.thread.id, selected]]);
  const selection = { id: selected.thread.id, lookupStarted: false, openingLink: true };
  expect(shouldRevalidateSelectedComment(makeComments([selected], { nextCursor: "next" }), received, selection)).toBe(false);
  expect(shouldRevalidateSelectedComment(makeComments([selected]), received, selection)).toBe(false);
  expect(shouldRevalidateSelectedComment(makeComments(), received, selection)).toBe(true);
  expect(shouldRevalidateSelectedComment(makeComments(), new Map(), selection)).toBe(false);
  const earlyLookup = { ...selection, lookupStarted: true };
  expect(shouldRevalidateSelectedComment(makeComments([], { nextCursor: "next" }), new Map(), earlyLookup)).toBe(false);
  expect(shouldRevalidateSelectedComment(makeComments(), new Map(), earlyLookup)).toBe(true);
  expect(shouldRevalidateSelectedComment(makeComments([selected]), new Map(), earlyLookup)).toBe(false);
});

test.each([
  { exhaustionSeq: 5, liveSeq: 8 },
  { exhaustionSeq: 8, liveSeq: 5 },
])("an empty read must cover both list exhaustion and a newer live event", sequence => {
  const { exhaustionSeq, liveSeq } = sequence;
  expect(decideCommentAbsence(6, { exhaustionSeq, liveSeq, afterSeq: 0 })).toEqual({ kind: "verify", afterSeq: 8 });
  expect(decideCommentAbsence(6, { exhaustionSeq, liveSeq, afterSeq: 8 })).toEqual({ kind: "ignore" });
  expect(decideCommentAbsence(9, { exhaustionSeq, liveSeq, afterSeq: 8 })).toEqual({ kind: "confirm" });
});

test("another verification requires new evidence beyond the previous boundary", () => {
  expect(decideCommentAbsence(9, { exhaustionSeq: 10, liveSeq: 7, afterSeq: 8 })).toEqual({ kind: "verify", afterSeq: 10 });
  expect(decideCommentAbsence(11, { exhaustionSeq: 10, liveSeq: 7, afterSeq: 10 })).toEqual({ kind: "confirm" });
});

test("retry rechecks a failed deep link even if the final active page proves there is no archive", () => {
  const empty = makeComments([], { resolvedCount: 0 });
  const selection = { id: "deleted", lookupStarted: false, openingLink: false };
  expect(shouldRevalidateSelectedComment(empty, new Map(), selection)).toBe(false);
  expect(shouldRevalidateSelectedComment(empty, new Map(), { ...selection, hasError: true })).toBe(true);
});

test("a targeted update on a new revision retains the actual selection with a provisional anchor", () => {
  const selected = optimisticCommentEntry(makeThread({ id: "selected" }));
  const other = optimisticCommentEntry(makeThread({ id: "other" }));
  const previous = makeComments([selected]);
  const update = { page: makeComments([other], { contentRevision: OTHER_REVISION }), entry: other,
    selectedId: selected.thread.id, deleted: new Set<string>(), readStartedSeq: 1, liveSeq: 1 };
  const merged = acceptTargetedComment(previous, update);
  expect(merged?.contentRevision).toBe(OTHER_REVISION);
  expect(merged?.threads).toEqual([other, { ...selected, anchorPending: true }]);
  expect(acceptTargetedComment(previous, { ...update, deleted: new Set([selected.thread.id]) })?.threads).toEqual([other]);
});

test("a linked active entry outside the counted membership retains its exact anchor and schedules a recount", () => {
  const reopened = optimisticCommentEntry(makeThread({ status: "addressed", threadVersion: 3 }));
  const snapshot = makeComments([], { resolvedCount: 1 });
  const update = { page: makeComments([reopened]), entry: reopened, linked: true,
    selectedId: reopened.thread.id, deleted: new Set<string>(), readStartedSeq: 1, liveSeq: 0 };
  expect(acceptTargetedComment(snapshot, update)).toMatchObject({
    threads: [reopened], resolvedCount: 1, recountRequired: true,
  });
  expect(acceptTargetedComment({ ...snapshot, resolvedCount: 0 }, update)?.recountRequired).toBeUndefined();
});

test("the linked reopen protects a required recount from older archive requests", () => {
  const open = makeThread({ status: "open", threadVersion: 3 });
  const old = optimisticCommentEntry({ ...open, status: "resolved", threadVersion: 2 });
  const active = { ...countFromCommentPage(makeComments([], { resolvedCount: 1 })), recountRequired: true };
  const membership: ResolvedMembership = {
    generation: 0, lastPossibleIncrease: 0, lastUnverifiableChange: 0, changes: new Map(),
  };
  expect(linkedLookupNeedsRecount(active, open)).toBe(true);
  recordResolvedMembershipChange(membership, false, open);
  const stale = makeComments([old], { resolvedCount: 1 });
  expect(countFromCommentPage(stale, active, { retain: retainResolvedCount(stale, 0, membership) }))
    .toMatchObject({ resolvedCount: 1, recountRequired: true });
  const fresh = makeComments([optimisticCommentEntry(open)], { resolvedCount: 0 });
  expect(countFromCommentPage(fresh, active, { retain: retainResolvedCount(fresh, 1, membership) }))
    .toMatchObject({ resolvedCount: 0, recountRequired: false });
});

test.each(["active", "linked"] as const)("a linked resolve requires a fresh count when the %s reply arrives first", order => {
  const open = optimisticCommentEntry(makeThread());
  const closed = { ...open, thread: { ...open.thread, status: "resolved" as const, threadVersion: open.thread.threadVersion + 1 } };
  const selectedId = open.thread.id;
  const deleted = new Set<string>();
  const membership: ResolvedMembership = {
    generation: 0, lastPossibleIncrease: 0, lastUnverifiableChange: 0, changes: new Map(),
  };
  const stale = makeComments([open], { resolvedCount: 0 });
  let snapshot = { ...makeComments([], { nextCursor: "next" }), ...countFromCommentPage(makeComments([], { resolvedCount: 0 })) };
  const acceptPage = (page: Comments, generation: number) => {
    snapshot = acceptActiveComments(snapshot, {
      page, received: new Map(page.threads.map(item => [item.thread.id, item])), selectedId,
      deleted, confirmed: new Set(), completedSeq: 3, retainCount: retainResolvedCount(page, generation, membership),
    });
  };
  if (order === "active") acceptPage(stale, 0);
  expect(linkedLookupNeedsRecount(snapshot, closed.thread)).toBe(true);
  recordResolvedMembershipChange(membership, true, closed.thread);
  const targeted = acceptTargetedComment(snapshot, { page: makeComments([closed]), entry: closed,
    selectedId, deleted, readStartedSeq: 2, liveSeq: 0, linked: true });
  if (!targeted) throw new Error("Expected the selected discussion");
  snapshot = targeted;
  if (order === "linked") acceptPage(stale, 0);
  expect(snapshot).toMatchObject({ threads: [closed], recountRequired: true });
  acceptPage(makeComments([], { resolvedCount: 1 }), membership.generation);
  expect(snapshot).toMatchObject({ threads: [closed], resolvedCount: 1, recountRequired: false });
  expect(linkedLookupNeedsRecount(snapshot, closed.thread)).toBe(false);
});

test("a stale targeted read can verify geometry without replacing newer discussion data", () => {
  const thread = makeThread();
  const unverified = { ...optimisticCommentEntry({ ...thread, status: "resolved", threadVersion: 2 }),
    anchorPending: true };
  const snapshot = makeComments([unverified], { contentRevision: OTHER_REVISION, resolvedCount: 1 });
  const entry = optimisticCommentEntry(thread);
  const exact = { ...entry, anchorStatus: { ...entry.anchorStatus, renderId: "render-current" } };
  const update = { page: makeComments([exact], { contentRevision: OTHER_REVISION }), entry: exact,
    selectedId: thread.id, deleted: new Set<string>(), readStartedSeq: 1, liveSeq: 2 };
  const merged = acceptTargetedComment(snapshot, update);
  expect(merged?.threads).toEqual([{ ...exact, thread: unverified.thread }]);
  expect(merged?.resolvedCount).toBe(1);
  expect(acceptTargetedComment(snapshot, { ...update, deleted: new Set([thread.id]) })).toBe(snapshot);
  const oldCandidate = { ...exact, anchorStatus: { ...exact.anchorStatus, status: "candidate" as const } };
  expect(acceptTargetedComment(snapshot, { ...update, entry: oldCandidate })?.threads)
    .toEqual([{ ...oldCandidate, thread: unverified.thread }]);
  const stalePage = { ...update.page, warnings: [{
    code: "stale_anchor_render", message: "Previous render", severity: "warning" as const, targetId: thread.id,
  }] };
  const [stale] = normalizeCommentPage(stalePage, 3).threads;
  if (!stale) throw new Error("Expected the targeted comment");
  expect(stale.anchorPending).toBe(true);
  expect(acceptTargetedComment(snapshot, { ...update, page: stalePage, entry: stale })).toBe(snapshot);
});

test.each(["missing", "ambiguous", "candidate"] as const)(
  "a confirmed %s anchor replaces a provisional exact anchor without rolling back the thread",
  status => {
    const original = optimisticCommentEntry(makeThread());
    const stale = { ...original, thread: { ...original.thread, threadVersion: 2 }, anchorPending: true };
    const verified = { ...original, anchorStatus: { ...original.anchorStatus, status, renderId: "render-current" } };
    const expected = { ...verified, thread: stale.thread };
    expect(mergeCommentEntry(stale, verified)).toEqual(expected);
    expect(mergeCommentEntry(verified, stale)).toEqual(expected);
  },
);

test("a matching unselected thread retains its newer reply when the source revision changes", () => {
  const initial = optimisticCommentEntry(makeThread({ id: "unselected" }));
  const selected = optimisticCommentEntry(makeThread({ id: "selected" }));
  const reply = { id: "reply", author: "human", body: "Concurrent reply", createdAt: initial.thread.createdAt } as const;
  const newer = { ...initial.thread, threadVersion: 2, messages: [...initial.thread.messages, reply] };
  const previous = makeComments([selected, { ...initial, thread: newer }]);
  const next = { ...initial, anchorStatus: { ...initial.anchorStatus, renderId: "render-current" } };
  const page = makeComments([selected, next], { contentRevision: OTHER_REVISION });
  const update = { page, received: new Map(page.threads.map(item => [item.thread.id, item])), confirmed: new Set<string>(),
    deleted: new Set<string>(), retainCount: false, selectedId: selected.thread.id, completedSeq: 1 };
  expect(acceptActiveComments(previous, update).threads).toEqual([selected, { ...next, thread: newer }]);
  expect(acceptActiveComments({ ...previous, workingCopyId: "another-copy" }, update).threads).toEqual([selected, next]);
});

test.each(["active", "archive"] as const)("a confirmed reply survives a missing row followed by an older %s page", destination => {
  const status = destination === "active" ? "open" : "resolved";
  const original = optimisticCommentEntry(makeThread({ id: "comment", status }));
  const other = optimisticCommentEntry(makeThread({ id: "other" }));
  const reply = { id: "reply", author: "human", createdAt: original.thread.createdAt, body: "Confirmed reply" } as const;
  const newer = { ...original.thread, threadVersion: 2, messages: [...original.thread.messages, reply] };
  const afterEvent = applyOptimisticThread(makeComments([original, other]), newer, "wc-1", OTHER_REVISION);
  const nextCursor = destination === "active" ? "second" : undefined;
  const page = makeComments([other], { contentRevision: OTHER_REVISION, nextCursor, resolvedCount: destination === "archive" ? 1 : 0 });
  const update = { page, received: new Map([[other.thread.id, other]]), confirmed: new Set<string>(),
    deleted: new Set<string>(), retainCount: false, selectedId: null };
  const first = acceptActiveComments(afterEvent, { ...update, completedSeq: 0, refreshingArchive: destination === "archive" });
  expect(first.threads).toEqual([other]);
  const currentAnchor = { ...original, anchorStatus: { ...original.anchorStatus, renderId: "render-current" } };
  const next = destination === "active"
    ? acceptActiveComments(first, { ...update, page: { ...page, threads: [currentAnchor], nextCursor: undefined },
      received: new Map([...update.received, [currentAnchor.thread.id, currentAnchor]]), completedSeq: 1 })
    : acceptResolvedComments(first, { ...update, page: { ...page, threads: [currentAnchor] },
      received: new Map([[currentAnchor.thread.id, currentAnchor]]) });
  expect(next.threads).toEqual([other, { ...currentAnchor, thread: newer }]);
});

test("a complete empty review refresh releases all 300 previously read thread versions", () => {
  const statuses = ["open", "addressed", "resolved"] as const;
  const rows = Array.from({ length: 300 }, (_, index) => optimisticCommentEntry(makeThread({
    id: `comment-${index}`, status: statuses[index % statuses.length],
  })));
  const previous = mergeCommentsSnapshot(null, makeComments(rows), new Set());
  expect(previous.threadVersions?.size).toBe(300);
  const next = acceptActiveComments(previous, {
    page: makeComments([], { resolvedCount: 0 }),
    received: new Map(), confirmed: new Set(), deleted: new Set(), retainCount: false, selectedId: null, completedSeq: 1,
  });
  expect(next.threads).toEqual([]);
  expect(next.threadVersions?.size).toBe(0);
});

test.each([undefined, "unread"] as const)("an archive replacement with cursor %s discards absent versions", nextCursor => {
  const active = optimisticCommentEntry(makeThread({ id: "active" }));
  const deletedActive = optimisticCommentEntry(makeThread({ id: "deleted-active" }));
  const deletedResolved = optimisticCommentEntry(makeThread({ id: "deleted-resolved", status: "resolved" }));
  const keptResolved = optimisticCommentEntry(makeThread({ id: "kept-resolved", status: "resolved" }));
  const previous = mergeCommentsSnapshot(null, makeComments([deletedActive, deletedResolved, keptResolved]), new Set());
  const update = { confirmed: new Set<string>(), deleted: new Set<string>(), retainCount: false, selectedId: null };
  const afterActive = acceptActiveComments(previous, {
    ...update, page: makeComments([active], { resolvedCount: 1 }), received: new Map([[active.thread.id, active]]),
    completedSeq: 1, refreshingArchive: true,
  });
  expect(afterActive.threadVersions?.has(deletedActive.thread.id)).toBe(false);
  expect(afterActive.threadVersions?.has(deletedResolved.thread.id)).toBe(true);
  const next = acceptResolvedComments(afterActive, {
    ...update, page: makeComments([keptResolved], { resolvedCount: 1, nextCursor }),
    received: new Map([[keptResolved.thread.id, keptResolved]]),
  });
  expect(next.threads).toEqual([active, keptResolved]);
  expect([...next.threadVersions?.keys() ?? []].sort()).toEqual([active.thread.id, keptResolved.thread.id]);
});

test("the confirmed-version cache stays within the working copy and discards deleted threads", () => {
  const original = optimisticCommentEntry(makeThread({ id: "comment" }));
  const newer = { ...original.thread, threadVersion: 2 };
  const cached = applyOptimisticThread(makeComments([]), newer, "wc-1", REVISION, { deferAnchor: true });
  if (!cached) throw new Error("Expected a version snapshot");
  expect(cached.threads).toEqual([]);
  expect(cached.threadVersions?.get(newer.id)).toEqual(newer);
  const page = makeComments([original], { workingCopyId: "another-copy" });
  const switched = mergeCommentsSnapshot(cached, page, new Set());
  expect(switched.threads).toEqual([original]);
  expect(switched.threadVersions?.get(newer.id)).toEqual(original.thread);
  const deleted = forgetCommentVersion(cached, newer.id);
  expect(deleted.threadVersions?.has(newer.id)).toBe(false);
  const delayed = mergeCommentsSnapshot(deleted, makeComments([original]), new Set(), new Set([newer.id]));
  expect(delayed.threads).toEqual([]);
  expect(delayed.threadVersions?.has(newer.id)).toBe(false);
});

function staleAnchorPage(entry: Comments["threads"][number]) {
  return normalizeCommentPage(makeComments([entry], {
    contentRevision: OTHER_REVISION,
    warnings: [{ code: "stale_anchor_render", message: "Previous render", severity: "warning", targetId: entry.thread.id }],
  }), 3);
}

test("the newest verified anchor wins across list and targeted reads on the same source revision", () => {
  const exact = optimisticCommentEntry(makeThread());
  const missing = { ...exact, anchorStatus: { ...exact.anchorStatus, status: "missing" as const } };
  const previous = normalizeCommentPage(makeComments([exact]), 1);
  const page = normalizeCommentPage(makeComments([missing]), 3);
  const [entry] = page.threads;
  if (!entry) throw new Error("Expected the missing anchor");
  const selectedId = exact.thread.id;
  const deleted = new Set<string>();
  const fromTargeted = acceptTargetedComment(previous, { page, entry, selectedId, deleted, readStartedSeq: 3, liveSeq: 3 });
  const delayedExact = { ...exact, thread: { ...exact.thread, threadVersion: 2 } };
  const delayedPage = normalizeCommentPage(makeComments([delayedExact]), 2);
  const received = new Map<string, Comments["threads"][number]>();
  accumulateCommentPage(received, delayedPage);
  const accepted = acceptActiveComments(fromTargeted, {
    page: delayedPage, received, selectedId, deleted, confirmed: new Set(), retainCount: false, completedSeq: 4,
  });
  const expected = [{ ...entry, thread: delayedExact.thread }];
  expect(accepted.threads).toEqual(expected);
  accumulateCommentPage(received, page);
  expect([...received.values()]).toEqual(expected);
  expect(mergeCommentEntry(entry, { ...delayedExact, anchorOptimistic: true, anchorReadSeq: 5 }))
    .toEqual(expected[0]);
  expect(mergeCommentEntry(entry, { ...delayedExact, anchorPending: true, anchorReadSeq: 5 }))
    .toEqual(expected[0]);
});

test("a newer active thread with an exact anchor from a stale render accepts an older targeted proof", () => {
  const thread = makeThread();
  const latest = optimisticCommentEntry({ ...thread, threadVersion: 3 });
  const page = staleAnchorPage(latest);
  const received = new Map<string, Comments["threads"][number]>();
  accumulateCommentPage(received, page);
  const selectedId = thread.id;
  const deleted = new Set<string>();
  const previous = acceptActiveComments(null, {
    page, received, confirmed: new Set(), deleted, retainCount: false, selectedId, completedSeq: 1,
  });
  expect(previous.threads).toEqual([{ ...latest, anchorPending: true }]);
  const exact = { ...latest, thread, anchorStatus: { ...latest.anchorStatus, renderId: "render-verified" } };
  const accepted = acceptTargetedComment(previous, {
    page: makeComments([exact], { contentRevision: OTHER_REVISION }), entry: exact, selectedId, deleted,
    liveSeq: 2, readStartedSeq: 3,
  });
  expect(accepted?.threads).toEqual([{ ...exact, thread: latest.thread }]);
});

test.each(["active", "resolved"] as const)("a delayed %s page updates the thread without undoing a verified anchor", status => {
  const thread = makeThread({ status: status === "active" ? "open" : "resolved" });
  const original = optimisticCommentEntry(thread);
  const verified = { ...original, anchorReadSeq: 2, anchorStatus: { ...original.anchorStatus, renderId: "render-verified" } };
  const latest = { ...original, thread: { ...thread, threadVersion: 3 } };
  const previous = makeComments([verified], { contentRevision: OTHER_REVISION });
  const candidate = { ...latest, anchorStatus: { ...latest.anchorStatus, status: "candidate" as const } };
  for (const page of [staleAnchorPage(latest), normalizeCommentPage(makeComments([candidate], { contentRevision: OTHER_REVISION }), 1)]) {
    const received = new Map<string, Comments["threads"][number]>();
    accumulateCommentPage(received, page);
    const update = { page, received, confirmed: new Set<string>(), deleted: new Set<string>(), retainCount: false, selectedId: thread.id };
    const accepted = status === "active"
      ? acceptActiveComments(previous, { ...update, completedSeq: 1 })
      : acceptResolvedComments(previous, update);
    expect(accepted.threads).toEqual([{ ...verified, thread: latest.thread }]);
  }
});

test("page accumulation preserves version and verified geometry regardless of page order", () => {
  const original = optimisticCommentEntry(makeThread());
  const newest = { ...original, thread: { ...original.thread, threadVersion: 4 } };
  const exact = { ...original, anchorStatus: { ...original.anchorStatus, renderId: "render-verified" } };
  const verifiedPage = makeComments([exact], { contentRevision: OTHER_REVISION });
  const stalePage = staleAnchorPage(newest);
  for (const pages of [[verifiedPage, stalePage], [stalePage, verifiedPage]]) {
    const received = new Map<string, Comments["threads"][number]>();
    for (const page of pages) accumulateCommentPage(received, page);
    expect([...received.values()]).toEqual([{ ...exact, thread: newest.thread }]);
  }
});

test("an inline update during a revision change carries its version forward without confirming old geometry", () => {
  const original = optimisticCommentEntry(makeThread());
  const thread = { ...original.thread, threadVersion: 5 };
  const selectedId = thread.id;
  const cached = applyOptimisticThread(makeComments([original]), thread, "wc-1", OTHER_REVISION, { selectedId });
  expect(cached?.contentRevision).toBe(REVISION);
  expect(cached?.threads).toEqual([{ ...original, thread, anchorPending: true }]);
  const exact = { ...original, anchorStatus: { ...original.anchorStatus, renderId: "render-verified" } };
  const verified = mergeCommentsSnapshot(cached, makeComments([exact], { contentRevision: OTHER_REVISION }), new Set(), undefined, { selectedId });
  expect(verified.threads).toEqual([{ ...exact, thread }]);
});

test("prunes missing reply drafts only from a complete list and always prunes tombstones", () => {
  const ids = ["present", "missing", "deleted"];
  const deleted = new Set(["deleted"]);
  expect(removedReplyDrafts(ids, null, deleted)).toEqual(["deleted"]);
  const comments = makeComments(["present", "deleted"].map(id => {
    const thread = makeThread({ id });
    return { thread, anchorStatus: { status: "exact", anchor: thread.target, renderId: thread.observed.renderId } };
  }));
  expect(removedReplyDrafts(ids, { ...comments, nextCursor: "more" }, deleted)).toEqual(["deleted"]);
  expect(removedReplyDrafts(ids, comments, deleted)).toEqual(["missing", "deleted"]);
});

test("a paginated refresh never converts a cached anchor into a candidate", () => {
  const linked = makeThread({ id: "linked" });
  const deleted = makeThread({ id: "deleted" });
  const previous = applyOptimisticThread(
    applyOptimisticThread(null, linked, "wc-1", REVISION), deleted, "wc-1", REVISION,
  );
  const partial = makeComments(previous?.threads.slice(1), { contentRevision: OTHER_REVISION, nextCursor: "more" });
  const optimistic = new Set<string>();
  const tombstones = new Set([deleted.id]);
  const merged = mergeCommentsSnapshot(previous, partial, optimistic, tombstones);

  expect(merged.nextCursor).toBe("more");
  expect(merged.threads).toEqual([]);
  const current = mergeCommentsSnapshot(previous, { ...partial, contentRevision: REVISION }, optimistic, tombstones);
  expect(current.threads.map(({ thread, anchorStatus }) => [thread.id, anchorStatus.status])).toEqual([["linked", "exact"]]);
  expect(mergeCommentsSnapshot(merged, { ...partial, nextCursor: undefined }, optimistic, tombstones).threads).toEqual([]);
});

test("exhausting active pages preserves deferred anchors and removes missing active threads", () => {
  const first = optimisticCommentEntry(makeThread({ id: "first" }));
  const closed = optimisticCommentEntry(makeThread({ id: "closed", status: "resolved" }));
  const missing = optimisticCommentEntry(makeThread({ id: "missing" }));
  const updated = optimisticCommentEntry(makeThread({ id: "updated-by-event" }));
  const partial = makeComments([first, closed, missing, updated], { nextCursor: "second" });

  const final = mergeCommentsSnapshot(partial, makeComments([first]), new Set([updated.thread.id]), undefined,
    { deferred: item => item.thread.status === "resolved" });
  expect(final.threads).toEqual([first, closed, updated]);
  expect(removedReplyDrafts(["closed", "updated-by-event", "missing"], final, new Set())).toEqual(["missing"]);
});

test("retains only the selected card with provisional geometry across revisions", () => {
  const selected = optimisticCommentEntry(makeThread({ id: "selected", threadVersion: 3 }));
  const unrelated = optimisticCommentEntry(makeThread({ id: "unrelated", status: "resolved" }));
  const previous = makeComments([selected, unrelated]);
  const next = makeComments([], { contentRevision: OTHER_REVISION, nextCursor: "another-page" });
  const retention = { selectedId: selected.thread.id, deferred: () => true };
  const merged = mergeCommentsSnapshot(previous, next, new Set(), undefined, retention);
  expect(merged.threads).toEqual([{ ...selected, anchorPending: true }]);

  const verified = { ...selected, thread: { ...selected.thread, threadVersion: 2 },
    anchorStatus: { ...selected.anchorStatus, renderId: "render-on-new-revision" } };
  const authoritative = { ...next, threads: [verified], nextCursor: undefined };
  expect(mergeCommentsSnapshot(previous, authoritative, new Set(), undefined, retention).threads)
    .toEqual([{ ...verified, thread: selected.thread }]);
  expect(mergeCommentsSnapshot(merged, authoritative, new Set(), undefined, retention).threads)
    .toEqual([{ ...verified, thread: selected.thread }]);
  expect(mergeCommentsSnapshot(previous, next, new Set(), new Set([selected.thread.id]), retention).threads)
    .toEqual([]);
});

test("confirmed resolve and reopen move the same exact anchor and adjust the archived count once", () => {
  const thread = makeThread({ id: "moving", status: "addressed" });
  const original = optimisticCommentEntry(thread);
  const comments = makeComments([original], { resolvedCount: 7 });
  const resolved = { ...thread, status: "resolved" as const, threadVersion: thread.threadVersion + 1 };
  const closed = applyOptimisticThread({ ...comments, ...countFromCommentPage(comments) }, resolved, "wc-1", REVISION);
  expect(closed?.resolvedCount).toBe(8);
  expect(closed?.threads).toEqual([{ ...original, thread: resolved }]);
  expect(applyOptimisticThread(closed, resolved, "wc-1", REVISION)?.resolvedCount).toBe(8);
  const open = { ...resolved, status: "open" as const, threadVersion: resolved.threadVersion + 1 };
  const reopened = applyOptimisticThread(closed, open, "wc-1", REVISION);
  expect(reopened?.resolvedCount).toBe(7);
  expect(reopened?.threads).toEqual([{ ...original, thread: open }]);
});

test("a skipped version needs a fresh count when the current snapshot did not include the thread", () => {
  const open = makeThread({ id: "reopened", threadVersion: 1 });
  const resolved = { ...open, status: "resolved" as const, threadVersion: 2 };
  const reply = { ...open, threadVersion: 3 };
  const active = makeComments([], { resolvedCount: 1 });
  const snapshot = { ...active, ...countFromCommentPage(active), threads: [optimisticCommentEntry(open)] };
  const updated = applyOptimisticThread(snapshot, reply, "wc-1", REVISION);
  expect(updated).toMatchObject({ resolvedCount: 1, recountRequired: true, threads: [{ thread: reply }] });

  const archive = makeComments([optimisticCommentEntry(resolved)], { resolvedCount: 1 });
  const counted = countFromCommentPage(archive);
  expect(changeResolvedCount(counted, open.id, open, reply)).toMatchObject({ resolvedCount: 0 });
  expect(changeResolvedCount(counted, open.id, open, resolved)).toEqual({});
});

test("a matching membership hash preserves counted membership from all active pages", () => {
  const earlier = optimisticCommentEntry(makeThread({ id: "first-page" }));
  const last = optimisticCommentEntry(makeThread({ id: "last-page" }));
  const update = { confirmed: new Set<string>(), deleted: new Set<string>(), retainCount: false, selectedId: null };
  const count = { resolvedCount: 0, resolvedMembershipHash: `sha256:${"a".repeat(64)}` };
  const first = acceptActiveComments(null, {
    ...update, page: makeComments([earlier], { ...count, nextCursor: "second" }),
    received: new Map([[earlier.thread.id, earlier]]), completedSeq: 0,
  });
  const second = acceptActiveComments(first, {
    ...update, page: makeComments([last], count), continuing: true,
    received: new Map([[earlier.thread.id, earlier], [last.thread.id, last]]), completedSeq: 1,
  });
  expect(second.countedMembership).toEqual(new Map([earlier, last].map(({ thread }) =>
    [thread.id, { resolved: false, threadVersion: thread.threadVersion }])));
  const closed = { ...earlier.thread, status: "resolved" as const, threadVersion: 2 };
  const next = applyOptimisticThread(second, closed, "wc-1", REVISION);
  expect(next?.resolvedCount).toBe(1);
  expect(next?.recountRequired).toBe(false);
  expect(next?.resolvedMembershipHash).toBeUndefined();
});

test.each(["changed hash", "no hash"])("a resolve and reopen with the same total require a recount with %s", proof => {
  const open = makeThread({ id: "first-page" });
  const earlier = optimisticCommentEntry(open);
  const reopened = optimisticCommentEntry(makeThread({ id: "reopened", status: "open", threadVersion: 2 }));
  const previous = makeComments([earlier], { resolvedCount: 1, nextCursor: "second",
    resolvedMembershipHash: proof === "changed hash" ? `sha256:${"a".repeat(64)}` : undefined });
  const page = makeComments([reopened], { resolvedCount: 1,
    resolvedMembershipHash: proof === "changed hash" ? `sha256:${"b".repeat(64)}` : undefined });
  const snapshot = acceptActiveComments({ ...previous, ...countFromCommentPage(previous) }, {
    page, received: new Map([[open.id, earlier], [reopened.thread.id, reopened]]),
    confirmed: new Set(), deleted: new Set(), retainCount: false, selectedId: null, completedSeq: 1, continuing: true,
  });
  expect(snapshot.countedMembership?.has(open.id)).toBe(false);
  const next = applyOptimisticThread(snapshot, { ...open, status: "resolved", threadVersion: 2 }, "wc-1", REVISION);
  expect(next?.resolvedCount).toBe(1);
  expect(next?.recountRequired).toBe(true);
});

test("a changed total is never incremented by an older row's resolve event", () => {
  const open = makeThread({ id: "first-page" });
  const earlier = optimisticCommentEntry(open);
  const last = optimisticCommentEntry(makeThread({ id: "last-page" }));
  const previous = makeComments([earlier], { resolvedCount: 0, nextCursor: "second" });
  const page = makeComments([last], { resolvedCount: 1 });
  const snapshot = acceptActiveComments({ ...previous, ...countFromCommentPage(previous) }, {
    page, received: new Map([[open.id, earlier], [last.thread.id, last]]),
    confirmed: new Set(), deleted: new Set(), retainCount: false, selectedId: null, completedSeq: 1, continuing: true,
  });
  const next = applyOptimisticThread(snapshot, { ...open, status: "resolved", threadVersion: 2 }, "wc-1", REVISION);
  expect(next?.resolvedCount).toBe(1);
  expect(next?.recountRequired).toBe(true);
  expect(next?.threads[0]).toMatchObject({ thread: { status: "resolved" }, anchorStatus: { status: "exact" } });
});

test("the archive replaces reread rows but preserves a selected and concurrently confirmed row", () => {
  const resolved = (id: string) => optimisticCommentEntry(makeThread({ id, status: "resolved" }));
  const selected = resolved("selected");
  const confirmed = resolved("confirmed");
  const absent = resolved("absent");
  const tombstone = resolved("deleted");
  const received = resolved("received");
  const previous = makeComments([selected, confirmed, absent, tombstone]);
  const next = acceptResolvedComments(previous, {
    page: makeComments([received, tombstone], { nextCursor: "unread", resolvedCount: 3 }),
    received: new Map([[received.thread.id, received], [tombstone.thread.id, tombstone]]),
    confirmed: new Set([confirmed.thread.id]), deleted: new Set([tombstone.thread.id]), retainCount: false,
    selectedId: selected.thread.id,
  });
  expect(next.resolvedCount).toBe(3);
  expect(next.threads).toEqual([received, selected, confirmed]);
});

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
      anchorOptimistic: true,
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
    expect(inserted?.threads[0]?.anchorPending).toBe(true);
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

  test("keeps an acknowledged reply in the open thread when an older list arrives", () => {
    const initial = makeThread();
    const previous = makeComments([optimisticCommentEntry(initial)]);
    const reply = { id: "message-reply", author: "human", body: "A new reply", createdAt: initial.createdAt } as const;
    const acknowledged = applyOptimisticThread(previous, {
      ...initial, threadVersion: initial.threadVersion + 1, messages: [...initial.messages, reply],
    }, "wc-1", REVISION);
    const refreshed = mergeCommentsSnapshot(acknowledged, previous, new Set());
    expect(refreshed.threads).toHaveLength(1);
    expect(refreshed.threads[0]?.thread.messages).toEqual([...initial.messages, reply]);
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

  test("keeps the anchor pending until the current revision verifies an older create response", () => {
    const created = makeThread({ observed: { ...makeThread().observed, contentRevision: OTHER_REVISION } });
    const existing = applyOptimisticThread(null, makeThread({ id: "thread-existing" }), "wc-1", REVISION);
    const next = applyOptimisticThread(existing, created, "wc-1", REVISION, { source: "create-response" });
    expect(next?.threads).toEqual([
      existing?.threads[0],
      { thread: created, anchorStatus: { status: "candidate", anchor: created.target, renderId: created.observed.renderId },
        anchorOptimistic: true, anchorPending: true },
    ]);
    expect(next?.contentRevision).toBe(REVISION);
    expect(next?.threads[1]?.thread.observed.contentRevision).toBe(OTHER_REVISION);
    const proof = optimisticCommentEntry(created);
    const verified = { ...proof, anchorStatus: { ...proof.anchorStatus, renderId: "render-current" }, anchorReadSeq: 2 };
    const page = makeComments([verified]);
    const accepted = acceptTargetedComment(next, {
      page, entry: verified, selectedId: created.id, deleted: new Set(), readStartedSeq: 2, liveSeq: 0,
    });
    expect(accepted?.threads[1]).toEqual(verified);
  });
});
