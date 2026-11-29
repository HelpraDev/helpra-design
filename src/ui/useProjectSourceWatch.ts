import { useEffect, type RefObject } from "react";
import type { ArtboardTransitionsPatch } from "../contracts/screen-transition.js";
import type { Thread } from "../contracts/review.js";
import type { DesignClient } from "./api.js";
import type { ApprovalCommitUpdate } from "./approvals/approvalOrder.js";
import type { ArtboardEdit } from "./projectArtboardEdits.js";
import type { NameEdit } from "./projectNames.js";
import { projectChangedEventSchema, reviewChangedEventSchema, type ArtboardAppearanceUpdate } from "./projectSourceEvents.js";

export function useProjectSourceWatch({
  client, workingCopyId, currentScope, refresh, poll, setOnline, refreshComments, readThread, reviewRefreshTimer,
  applyApprovalUpdate, applyArtboardEdit, applyNameEdit, applyTransitionUpdate, applyAppearanceUpdate,
}: {
  client: DesignClient;
  workingCopyId: string | undefined;
  currentScope: RefObject<{ workingCopyId: string | undefined; revision: string | undefined }>;
  refresh: () => Promise<boolean>;
  poll: () => void;
  setOnline: (online: boolean) => void;
  refreshComments: (change?: Thread | string) => Promise<unknown>;
  readThread: (id: string) => Promise<unknown>;
  reviewRefreshTimer: RefObject<ReturnType<typeof setTimeout> | undefined>;
  applyApprovalUpdate: (update: ApprovalCommitUpdate) => void;
  applyArtboardEdit: (edit: ArtboardEdit) => boolean;
  applyNameEdit: (edit: NameEdit) => boolean;
  applyTransitionUpdate: (update: { previousRevision?: string; contentRevision: string; updatedArtboards: readonly ArtboardTransitionsPatch[] }) => void;
  applyAppearanceUpdate: (update: { previousRevision?: string; contentRevision: string; operationId?: string; updated: readonly ArtboardAppearanceUpdate[] }) => boolean;
}): void {
  useEffect(() => {
    if (!workingCopyId) return;
    const controller = new AbortController();
    let debounce: ReturnType<typeof setTimeout> | undefined;
    void client.watch(workingCopyId, (rawEvent) => {
      const reviewEvent = reviewChangedEventSchema.safeParse(rawEvent);
      if (reviewEvent.success && reviewEvent.data.workingCopyId === workingCopyId) {
        const { threadId, thread, action } = reviewEvent.data;
        if (action === "deleted" && threadId) void refreshComments(threadId);
        else if (thread && thread.id === threadId) void refreshComments(thread);
        else if (threadId) void readThread(threadId);
        else {
          clearTimeout(reviewRefreshTimer.current);
          reviewRefreshTimer.current = setTimeout(() => void refreshComments(), 100);
        }
        return;
      }
      const parsed = projectChangedEventSchema.safeParse(rawEvent);
      if (parsed.success && parsed.data.workingCopyId === workingCopyId) {
        if (parsed.data.approvalUpdates?.length && parsed.data.reviewSequence !== undefined) {
          applyApprovalUpdate({ workingCopyId, reviewSequence: parsed.data.reviewSequence, updated: parsed.data.approvalUpdates });
          return;
        }
        if (parsed.data.contentRevision === currentScope.current.revision) return;
        if (parsed.data.artboardEdit && applyArtboardEdit(parsed.data.artboardEdit)) return;
        const { projectMetadata, canvasNameEdit } = parsed.data;
        if (projectMetadata && applyNameEdit({
          kind: "project", ...projectMetadata, workingCopyId,
          previousRevision: parsed.data.previousRevision ?? currentScope.current.revision,
          contentRevision: parsed.data.contentRevision,
        })) return;
        if (canvasNameEdit && applyNameEdit({ kind: "canvas", workingCopyId, ...canvasNameEdit })) return;
        const artboardOnly = parsed.data.changedPaths.length > 0 &&
          parsed.data.changedPaths.every((changed) => changed.endsWith("/artboard.json"));
        if (artboardOnly && parsed.data.transitionUpdates?.length) {
          applyTransitionUpdate({ previousRevision: parsed.data.previousRevision ?? currentScope.current.revision, contentRevision: parsed.data.contentRevision, updatedArtboards: parsed.data.transitionUpdates });
          return;
        }
        if (artboardOnly && parsed.data.appearanceUpdates?.length && applyAppearanceUpdate({
          previousRevision: parsed.data.previousRevision, contentRevision: parsed.data.contentRevision,
          operationId: parsed.data.appearanceOperationId, updated: parsed.data.appearanceUpdates,
        })) return;
      }
      clearTimeout(debounce);
      debounce = setTimeout(() => void refresh(), 180);
    }, controller.signal).catch(() => {
      if (!controller.signal.aborted) setOnline(false);
    });
    // A periodic check reconnects after a local service restart and catches external edits.
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void poll();
    }, 12000);
    return () => {
      controller.abort();
      clearInterval(timer);
      clearTimeout(debounce);
      clearTimeout(reviewRefreshTimer.current);
    };
  }, [client, workingCopyId, refresh, refreshComments, readThread, applyApprovalUpdate, applyTransitionUpdate, applyAppearanceUpdate, applyArtboardEdit, applyNameEdit, poll, setOnline, currentScope, reviewRefreshTimer]);

}
