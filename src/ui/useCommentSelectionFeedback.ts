import { useCallback, useRef, useState } from "react";
import { errorMessage } from "./api.js";
import { sameReadScope, selectedDiscussionId, type CommentSelectionReceipt } from "./commentListReads.js";

type SelectionError = CommentSelectionReceipt & { message: string };

export function useCommentSelectionFeedback() {
  const [error, setError] = useState<SelectionError>();
  const latestError = useRef<SelectionError>(undefined);
  const confirmedSelection = useRef<CommentSelectionReceipt>(undefined);
  const clearThreadError = useCallback((id?: string, seq = Infinity) => {
    const current = latestError.current;
    if (current && (id === undefined || current.threadId === id) && current.seq <= seq) {
      latestError.current = undefined;
      setError(undefined);
    }
  }, []);
  const clearClosedThreadError = useCallback((id: string) => {
    if (latestError.current?.threadId !== id) clearThreadError();
  }, [clearThreadError]);
  const reportThreadError = useCallback((read: CommentSelectionReceipt, reason: unknown) => {
    if (selectedDiscussionId() !== read.threadId) return;
    latestError.current = { ...read, message: errorMessage(reason) };
    setError(latestError.current);
  }, []);
  const confirmSelection = useCallback((read: CommentSelectionReceipt) => {
    if (selectedDiscussionId() !== read.threadId) return;
    const confirmed = confirmedSelection.current;
    if (confirmed?.threadId === read.threadId && sameReadScope(confirmed, read) &&
      (confirmed.seq > read.seq || (confirmed.threadVersion ?? 0) > (read.threadVersion ?? 0))) return;
    confirmedSelection.current = read;
    clearThreadError(read.threadId, read.seq);
  }, [clearThreadError]);
  return { error, latestError, confirmedSelection, confirmSelection, clearThreadError,
    reportThreadError, clearClosedThreadError };
}
