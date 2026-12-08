import { createContext } from "react";

export const linkedDiscussionOpeningTimeoutMs = 12_000;

export interface LinkedDiscussionOpening {
  workingCopyId: string;
  threadId: string;
  deadline: number;
}

export const LinkedDiscussionOpeningContext = createContext<LinkedDiscussionOpening | null>(null);

export function linkedDiscussionOpening(search: string, openedAt: number): LinkedDiscussionOpening | null {
  const query = new URLSearchParams(search);
  const workingCopyId = query.get("workingCopyId");
  const threadId = query.get("threadId");
  return workingCopyId && threadId ? { workingCopyId, threadId, deadline: openedAt + linkedDiscussionOpeningTimeoutMs } : null;
}
