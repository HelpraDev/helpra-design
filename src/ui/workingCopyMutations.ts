import { useMemo, type RefObject } from "react";
import { ApiError } from "./ApiError.js";

export type EnqueueWorkingCopyMutation = <T>(
  mutate: (expectedRevision: string, isCurrent: () => boolean) => Promise<T>,
) => Promise<T | undefined>;

export function createWorkingCopyMutationQueue(
  readRevision: () => string | undefined,
  onError: (error: unknown) => Promise<unknown>,
): EnqueueWorkingCopyMutation {
  let tail = Promise.resolve();
  return (mutate) => {
    const job = tail.then(async () => {
      const revision = readRevision();
      if (!revision) return;
      try {
        return await mutate(revision, () => readRevision() !== undefined);
      } catch (error) {
        if (readRevision() === undefined) return;
        await onError(error);
        throw error;
      }
    });
    tail = job.then(() => undefined, () => undefined);
    return job;
  };
}

export function useWorkingCopyMutationQueue(
  workingCopyId: string | undefined,
  currentScope: RefObject<{ workingCopyId: string | undefined; revision: string | undefined }>,
  refresh: () => Promise<boolean>,
): EnqueueWorkingCopyMutation {
  return useMemo(() => createWorkingCopyMutationQueue(
    () => currentScope.current.workingCopyId === workingCopyId ? currentScope.current.revision : undefined,
    async error => {
      if (!(error instanceof ApiError) || error.code === "source_conflict" || error.code === "invalid_response" || error.code === "service_unavailable") {
        await refresh();
      }
    },
  ), [workingCopyId, currentScope, refresh]);
}
