import type { Thread } from "../contracts/review.js";
import type { Comments } from "./models.js";

type VersionedStatus = Pick<Thread, "status" | "threadVersion">;
type CountedMember = { resolved: boolean; threadVersion: number };

export interface ResolvedCommentCount {
  resolvedCount?: number;
  resolvedMembershipHash?: string;
  countedMembership?: ReadonlyMap<string, CountedMember>;
  recountRequired?: boolean;
}

export interface ResolvedMembership {
  generation: number;
  lastPossibleIncrease: number;
  lastUnverifiableChange: number;
  changes: Map<string, { generation: number; threadVersion: number }>;
}

export function recordResolvedMembershipChange(current: ResolvedMembership, canIncrease: boolean,
  thread?: Pick<Thread, "id" | "threadVersion">): void {
  const generation = ++current.generation;
  if (canIncrease) current.lastPossibleIncrease = generation;
  if (!thread) {
    current.lastUnverifiableChange = generation;
    return;
  }
  const previous = current.changes.get(thread.id);
  current.changes.set(thread.id, { generation, threadVersion: Math.max(previous?.threadVersion ?? 0, thread.threadVersion) });
}

export function retainResolvedCount(page: Comments, readGeneration: number, current: ResolvedMembership): boolean {
  if (readGeneration === current.generation) return false;
  // A confirmed empty archive stays empty across changes that can only remove closed threads.
  if (page.resolvedCount === 0 && current.lastPossibleIncrease <= readGeneration) return false;
  if (current.lastUnverifiableChange > readGeneration) return true;
  // A page can have been read on the server after a mutation even if its request started earlier.
  const versions = new Map(page.threads.map(({ thread }) => [thread.id, thread.threadVersion]));
  for (const [id, change] of current.changes) {
    if (change.generation > readGeneration && (versions.get(id) ?? 0) < change.threadVersion) return true;
  }
  return false;
}

export function resolvedMembershipChanged(previous: VersionedStatus | undefined, updated: VersionedStatus,
  counted?: CountedMember): boolean {
  if (counted && counted.threadVersion >= updated.threadVersion) return false;
  if (counted && counted.resolved !== (updated.status === "resolved")) return true;
  if (!previous) return updated.status === "resolved" || updated.threadVersion > 1;
  // The cached row can miss a close followed by a reopen.
  if (updated.threadVersion > previous.threadVersion + 1) return true;
  return previous.threadVersion < updated.threadVersion && previous.status !== updated.status &&
    (previous.status === "resolved" || updated.status === "resolved");
}

export function linkedLookupNeedsRecount(state: ResolvedCommentCount | undefined,
  thread: Pick<Thread, "id" | "status" | "threadVersion">): boolean {
  const resolved = thread.status === "resolved";
  const counted = state?.countedMembership?.get(thread.id);
  if (counted) return counted.threadVersion < thread.threadVersion && counted.resolved !== resolved;
  // An active-only snapshot cannot identify which threads made up a nonempty archive.
  const count = state?.resolvedCount;
  return resolved ? !count : (count ?? 0) > 0;
}

export function countFromCommentPage(page: Comments, previous?: ResolvedCommentCount,
  options?: { retain?: boolean; continuing?: boolean }): ResolvedCommentCount {
  if (options?.retain && previous?.resolvedCount !== undefined) return {
    resolvedCount: previous.resolvedCount, resolvedMembershipHash: previous.resolvedMembershipHash,
    countedMembership: previous.countedMembership, recountRequired: previous.recountRequired,
  };
  // Equal totals can hide one thread resolving and another reopening between reads.
  const sameMembership = page.resolvedMembershipHash !== undefined &&
    previous?.resolvedMembershipHash === page.resolvedMembershipHash;
  const countedMembership = new Map(options?.continuing && sameMembership ? previous?.countedMembership : undefined);
  for (const { thread } of page.threads) {
    if ((countedMembership.get(thread.id)?.threadVersion ?? 0) <= thread.threadVersion)
      countedMembership.set(thread.id, { resolved: thread.status === "resolved", threadVersion: thread.threadVersion });
  }
  return {
    resolvedCount: page.resolvedCount,
    resolvedMembershipHash: page.resolvedMembershipHash,
    countedMembership,
    recountRequired: false,
  };
}

export function changeResolvedCount(state: ResolvedCommentCount, id: string, before?: VersionedStatus,
  after?: VersionedStatus): Partial<ResolvedCommentCount> {
  if (state.resolvedCount === undefined) return {};
  const counted = state.countedMembership?.get(id);
  if (!counted) {
    const uncertain = after ? resolvedMembershipChanged(before, after) : state.resolvedCount > 0;
    return uncertain ? { resolvedMembershipHash: undefined, recountRequired: true } : {};
  }
  if (after && after.threadVersion <= counted.threadVersion) return {};
  const isResolved = after?.status === "resolved";
  const membership = new Map(state.countedMembership);
  if (after) membership.set(id, { resolved: isResolved, threadVersion: after.threadVersion });
  else membership.delete(id);
  if (counted.resolved === isResolved) return { countedMembership: membership };
  return {
    resolvedCount: Math.max(0, state.resolvedCount + Number(isResolved) - Number(counted.resolved)),
    resolvedMembershipHash: undefined,
    countedMembership: membership,
  };
}
