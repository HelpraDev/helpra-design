import { ApiError } from "./ApiError.js";
import type { Thread } from "../contracts/review.js";
import type { DesignClient } from "./api.js";
import { accumulateCommentPage, normalizeCommentPage, type ResolvedList } from "./commentState.js";
import { localized } from "./localizedCopy.js";
import { commentsSchema, type Comments } from "./models.js";
import { projectRefreshTimeoutMs } from "./projectRefresh.js";
import type { ResolvedCommentCount } from "./resolvedCommentCount.js";

const activePageSize = 200;
export const maxCommentPageRestarts = 2;
export const resolvedPageSize = 50;
export const initialResolvedList: ResolvedList = { loaded: false, loading: false, hasMore: false, error: "" };

export interface ResolvedPages {
  targetSize: number;
  scope?: CommentReadScope;
  membership?: number;
  entries: Set<string>;
  cursor?: string;
  groupMembershipHash?: string;
  paging?: boolean;
}

export function requestResolvedRange(cached: ResolvedPages, more: boolean): boolean {
  if (cached.paging) return false;
  if (more) cached.paging = true;
  cached.targetSize = Math.max(cached.targetSize, more ? cached.entries.size + resolvedPageSize : resolvedPageSize);
  return true;
}

export interface CommentReadScope {
  workingCopyId: string;
  revision: string;
  epoch: number;
  visibilityVersion?: number;
}

export type ActiveCommentScope = CommentReadScope & Pick<Comments, "groupMembershipHash">;

export type ActiveCommentRead = (revision: string, options?: {
  skipOpenThread?: boolean;
  archiveRestarts?: number;
  linked?: { threadId: string; onPage: (page: Comments) => void; startedEarly: () => boolean };
}) => Promise<boolean>;

export function beginCommentListRead() {
  const controller = new AbortController();
  let finish = () => {};
  const finished = new Promise<void>(resolve => { finish = resolve; });
  return { signal: controller.signal, abort: () => controller.abort(), finished, finish };
}

export type CommentListRead = ReturnType<typeof beginCommentListRead>;

export class CommentGroupsChanged extends Error {
  constructor() {
    super(localized("Список обсуждений изменился во время загрузки. Повторите попытку."));
  }
}

function differentCommentGroups(expected: string | undefined, actual: string | undefined): boolean {
  return expected !== undefined && actual !== undefined && expected !== actual;
}

export type CommentViewScope = {
  workingCopyId: string | undefined;
  revision: string | undefined;
  visibilityVersion?: number;
};

export type CommentConfirmation = Pick<CommentReadScope, "workingCopyId" | "revision"> & { seq: number };

export type CommentSelectionReceipt = CommentReadScope & { threadId: string; seq: number; threadVersion?: number };

export type CommentRevalidation = CommentReadScope & {
  seq: number;
  signal?: AbortSignal;
  reportsSelectionError: boolean;
  result: Promise<boolean>;
};

export function selectedDiscussionId(): string | null {
  return new URLSearchParams(location.search).get("threadId");
}

export interface CommentSnapshot extends Comments, ResolvedCommentCount {
  threadVersions?: ReadonlyMap<string, Thread>;
  list?: {
    revision: string;
    visibilityVersion?: number;
    lastExhaustedCompletedSeq: number;
    revalidateIds: readonly string[];
  };
}

export function exhaustedCompletedSeq(snapshot: CommentSnapshot | null, workingCopyId: string, revision: string): number {
  return snapshot?.workingCopyId === workingCopyId && snapshot.list?.revision === revision
    ? snapshot.list.lastExhaustedCompletedSeq : 0;
}

export function confirmationSeq(confirmation: CommentConfirmation | undefined, workingCopyId: string, revision: string): number {
  return confirmation?.workingCopyId === workingCopyId && confirmation.revision === revision ? confirmation.seq : 0;
}

export function confirmedSinceListStart(confirmations: ReadonlyMap<string, CommentConfirmation>, workingCopyId: string,
  revision: string, listStartedSeq: number): Set<string> {
  const ids = new Set<string>();
  for (const [id, confirmation] of confirmations) {
    if (confirmationSeq(confirmation, workingCopyId, revision) > listStartedSeq) ids.add(id);
  }
  return ids;
}

export function sameReadScope(first: CommentReadScope | undefined, second: CommentReadScope): boolean {
  return first?.workingCopyId === second.workingCopyId && first.revision === second.revision &&
    first.epoch === second.epoch && first.visibilityVersion === second.visibilityVersion;
}

export function isMissingThread(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 ||
    ((error.status ?? 0) < 500 && (error.code === "not_found" || error.code === "missing_reference")));
}

export function verifyCommentScope(page: Comments, scope: CommentReadScope): void {
  if (page.workingCopyId !== scope.workingCopyId || page.contentRevision !== scope.revision)
    throw new Error(localized("Ревизия обсуждений изменилась. Обновите проект."));
}

async function withCommentDeadline<T>(read: (signal: AbortSignal) => Promise<T>, scope?: AbortSignal): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException(
    localized("Сервис не успел загрузить обсуждение. Повторите попытку."), "TimeoutError",
  )), projectRefreshTimeoutMs);
  const signal = scope ? AbortSignal.any([scope, deadline.signal]) : deadline.signal;
  try {
    return await read(signal);
  } catch (reason) {
    throw signal.aborted ? signal.reason : reason;
  } finally {
    clearTimeout(timer);
  }
}

export function readCommentThread(client: DesignClient, workingCopyId: string, threadId: string, readSeq: number, scope?: AbortSignal) {
  return withCommentDeadline(signal => client.operation("design_list_comments", {
    workingCopyId, threadId, waitForOriginals: false,
  }, commentsSchema, signal), scope).then(page => normalizeCommentPage(page, readSeq));
}

export async function* readCommentPages(client: DesignClient, scope: CommentReadScope,
  status: "active" | "resolved", signal: AbortSignal,
  startPageRead: () => { membershipAtRequest: number; readSeq: number }, initialCursor?: string) {
  const cursors = new Set<string>();
  let cursor = initialCursor;
  let firstMembershipHash: string | undefined;
  let restarts = 0;
  let restarted = false;
  for (;;) {
    if (cursor) cursors.add(cursor);
    const { membershipAtRequest, readSeq } = startPageRead();
    const page = await withCommentDeadline(deadline => client.operation("design_list_comments", {
      workingCopyId: scope.workingCopyId, status, order: "newest", waitForOriginals: false,
      limit: status === "active" ? activePageSize : resolvedPageSize, cursor,
    }, commentsSchema, deadline), signal);
    signal.throwIfAborted();
    verifyCommentScope(page, scope);
    const hash = page.groupMembershipHash;
    if (!cursor) firstMembershipHash = hash;
    else if (status === "active" && differentCommentGroups(firstMembershipHash, hash)) {
      if (restarts >= maxCommentPageRestarts) throw new CommentGroupsChanged();
      restarts += 1;
      cursor = undefined;
      cursors.clear();
      restarted = true;
      continue;
    }
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error(localized("Повтор курсора обсуждений."));
    yield { page: normalizeCommentPage(page, readSeq), membershipAtRequest, restarted };
    if (!cursor) return;
    restarted = false;
  }
}

export async function* readResolvedCommentPages(client: DesignClient, scope: ActiveCommentScope, cached: ResolvedPages,
  membership: number, signal: AbortSignal, startPageRead: Parameters<typeof readCommentPages>[4]) {
  // An archive cursor is valid only for the group boundary it was read against.
  const append = sameReadScope(cached.scope, scope) && cached.membership === membership && Boolean(cached.cursor) &&
    !differentCommentGroups(scope.groupMembershipHash, cached.groupMembershipHash);
  const entries = new Set(append ? cached.entries : undefined);
  const result = new Map<string, Comments["threads"][number]>();
  let groupMembershipHash = append ? cached.groupMembershipHash : undefined;
  for await (const { page, membershipAtRequest } of readCommentPages(
    client, scope, "resolved", signal, startPageRead, append ? cached.cursor : undefined,
  )) {
    if (differentCommentGroups(scope.groupMembershipHash, page.groupMembershipHash) ||
      differentCommentGroups(groupMembershipHash, page.groupMembershipHash)) throw new CommentGroupsChanged();
    groupMembershipHash ??= page.groupMembershipHash;
    accumulateCommentPage(result, page);
    for (const { thread } of page.threads) entries.add(thread.id);
    const complete = !page.nextCursor || entries.size >= cached.targetSize;
    yield { page, membershipAtRequest, entries, result, append, groupMembershipHash, complete };
    if (complete) return;
  }
}
