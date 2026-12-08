import { useCallback, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { CommentSnapshot, CommentViewScope } from "./commentListReads.js";
import type { OpenProject } from "./models.js";
import type { RenderSourceChanges } from "./renderSourceChanges.js";

export function useProjectRevisions({ workingCopyId, currentScope, sourceChanges, setProject, setComments, setRenderRevision }: {
  workingCopyId: string | undefined;
  currentScope: RefObject<CommentViewScope>;
  sourceChanges: RenderSourceChanges;
  setProject: Dispatch<SetStateAction<OpenProject | null>>;
  setComments: Dispatch<SetStateAction<CommentSnapshot | null>>;
  setRenderRevision: (revision: string) => void;
}) {
  const [revisions, setRevisions] = useState<string[]>([]);
  const mutationVersion = useRef(0);
  const supersededRevisions = useRef(new Set<string>());
  const rememberRevision = useCallback((revision: string) => {
    setRevisions(previous => previous.includes(revision) ? previous : [revision, ...previous].slice(0, 50));
  }, []);
  const resetRevisions = useCallback(() => {
    mutationVersion.current = 0;
    supersededRevisions.current.clear();
    setRevisions([]);
  }, []);

  const claimFastRevision = useCallback((previousRevision: string | undefined, contentRevision: string,
    options: { allowRevisionReturn?: boolean; recordEmptySourceChange?: boolean; syncComments?: boolean } = {}) => {
    if (workingCopyId !== currentScope.current.workingCopyId) return false;
    const current = currentScope.current.revision;
    if (contentRevision !== current &&
        ((!options.allowRevisionReturn && supersededRevisions.current.has(contentRevision)) ||
          (previousRevision !== undefined && current && previousRevision !== current))) return false;
    mutationVersion.current += 1;
    if (previousRevision && previousRevision !== contentRevision) {
      supersededRevisions.current.add(previousRevision);
      if (options.recordEmptySourceChange) sourceChanges.record(contentRevision, previousRevision, []);
    }
    supersededRevisions.current.delete(contentRevision);
    currentScope.current = { ...currentScope.current, revision: contentRevision };
    setProject(previous => previous && previous.workingCopyId === workingCopyId
      ? { ...previous, contentRevision } : previous);
    if (options.syncComments) {
      setComments(previous => {
        if (!previous || previous.workingCopyId !== workingCopyId) return previous;
        if (previousRevision && previous.contentRevision !== previousRevision) return previous;
        return { ...previous, contentRevision };
      });
    }
    rememberRevision(contentRevision);
    return true;
  }, [workingCopyId, currentScope, sourceChanges, setProject, setComments, rememberRevision]);

  const recordFastRevision = useCallback(
    (previousRevision: string | undefined, contentRevision: string, allowRevisionReturn = false) =>
      claimFastRevision(previousRevision, contentRevision, {
        allowRevisionReturn,
        recordEmptySourceChange: true,
        syncComments: true,
      }),
    [claimFastRevision],
  );
  const applySourceRevisionFastPath = useCallback((previousRevision: string, contentRevision: string) => {
    const current = currentScope.current.revision;
    if (!current || current !== previousRevision || current === contentRevision) return false;
    // Preserve the changed paths recorded by the source watcher for targeted renders.
    if (!claimFastRevision(previousRevision, contentRevision)) return false;
    setRenderRevision(contentRevision);
    return true;
  }, [currentScope, claimFastRevision, setRenderRevision]);

  return { revisions, mutationVersion, supersededRevisions, rememberRevision, resetRevisions,
    recordFastRevision, applySourceRevisionFastPath };
}
