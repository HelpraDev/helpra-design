import { useEffect, useState, type RefObject } from "react";
import { gitLibraryEventSchema } from '../contracts/external-editor-events.js';
import type { ArtboardTransitionsPatch } from "../contracts/screen-transition.js";
import type { RenderSourceChanges } from "./renderSourceChanges.js";
import type { Thread } from "../contracts/review.js";
import type { DesignClient } from "./api.js";
import type { ApprovalCommitUpdate } from "./approvals/approvalOrder.js";
import type { ArtboardEdit } from "./projectArtboardEdits.js";
import type { NameEdit } from "./projectNames.js";
import { externalProjectUpdatedSchema, projectChangedEventSchema, reviewChangedEventSchema, type ArtboardAppearanceUpdate } from "./projectSourceEvents.js";
import { connectExternalEvents } from './external/editor-events.js';

function isPureSourceChange(changedPaths: readonly string[]): boolean {
  if (!changedPaths.length) return false;
  return changedPaths.every((p) =>
    p !== "design.manifest.json" &&
    p !== "design.lock.json" &&
    !p.startsWith("canvases/") &&
    !p.startsWith("design-system/") &&
    !p.startsWith("components/") &&
    !p.startsWith(".system/"),
  );
}

export function useProjectSourceWatch({
  client, workingCopyId, currentScope, sourceChanges, refresh, poll, setOnline, refreshComments, readLiveThread, reviewRefreshTimer,
  applyApprovalUpdate, applyArtboardEdit, applyNameEdit, applyTransitionUpdate, applyAppearanceUpdate, applySourceRevisionFastPath,
}: {
  client: DesignClient;
  workingCopyId: string | undefined;
  currentScope: RefObject<{ workingCopyId: string | undefined; revision: string | undefined }>;
  sourceChanges: RenderSourceChanges;
  refresh: () => Promise<boolean>;
  poll: () => void;
  setOnline: (online: boolean) => void;
  refreshComments: (change?: Thread | string) => Promise<unknown>;
  readLiveThread: (id: string) => Promise<unknown>;
  reviewRefreshTimer: RefObject<ReturnType<typeof setTimeout> | undefined>;
  applyApprovalUpdate: (update: ApprovalCommitUpdate) => void;
  applyArtboardEdit: (edit: ArtboardEdit) => boolean;
  applyNameEdit: (edit: NameEdit) => boolean;
  applyTransitionUpdate: (update: { previousRevision?: string; contentRevision: string; updatedArtboards: readonly ArtboardTransitionsPatch[] }) => void;
  applyAppearanceUpdate: (update: { previousRevision?: string; contentRevision: string; operationId?: string; updated: readonly ArtboardAppearanceUpdate[] }) => boolean;
  applySourceRevisionFastPath?: (previousRevision: string, contentRevision: string) => boolean;
}): number {
  const [workflowChanges, setWorkflowChanges] = useState(0);
  useEffect(() => {
    if (!workingCopyId) return;
    if (client.identity?.mode === 'external') {
      let previous = client.externalEvents?.snapshot()?.project;
      return connectExternalEvents(client, workingCopyId, event => {
        if (event.type !== 'external-state' || event.project?.access.workingCopyId !== workingCopyId) return;
        const next = event.project;
        setOnline(true);
        if (previous && previous.access.workingCopyId === workingCopyId) {
          if (next.workflow !== previous.workflow) setWorkflowChanges(value => value + 1);
          if (next.source !== previous.source || next.visibilityVersion !== previous.visibilityVersion || next.uiLibrary !== previous.uiLibrary) void refresh();
          else if (next.review && next.review !== previous.review) void refreshComments();
        }
        previous = next;
      });
    }
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const copy = workingCopyId;
    let streamOpen = false;
    let catchUp = false;
    function onChange(rawEvent?: unknown) {
      const library = gitLibraryEventSchema.safeParse(rawEvent);
      if (library.success) {
        if (library.data.workingCopyIds?.includes(copy)) void refresh();
        return;
      }
      if (typeof rawEvent === "object" && rawEvent && "type" in rawEvent &&
        (rawEvent.type === "project-unavailable" || rawEvent.type === "git-sync-state")) return;
      const external = externalProjectUpdatedSchema.safeParse(rawEvent);
      if (external.success && external.data.workingCopyId === copy) {
        setWorkflowChanges(value => value + 1);
        if (external.data.workflowOnly) return;
      }
      const reviewEvent = reviewChangedEventSchema.safeParse(rawEvent);
      if (reviewEvent.success && reviewEvent.data.workingCopyId === workingCopyId) {
        const { threadId, thread, action } = reviewEvent.data;
        if (action === "deleted" && threadId) void refreshComments(threadId);
        else if (thread && thread.id === threadId) void refreshComments(thread);
        else if (threadId) void readLiveThread(threadId);
        else {
          clearTimeout(reviewRefreshTimer.current);
          reviewRefreshTimer.current = setTimeout(() => void refreshComments(), 100);
        }
        return;
      }
      const parsed = projectChangedEventSchema.safeParse(rawEvent);
      if (parsed.success && parsed.data.workingCopyId === workingCopyId) {
        if (parsed.data.verifiedPreviousRevision)
          sourceChanges.record(parsed.data.contentRevision, parsed.data.verifiedPreviousRevision, parsed.data.changedPaths);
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
        const { appearanceUpdates } = parsed.data;
        if (appearanceUpdates?.length && (artboardOnly || appearanceUpdates.every(update => update.position)) && applyAppearanceUpdate({
          previousRevision: parsed.data.previousRevision, contentRevision: parsed.data.contentRevision,
          operationId: parsed.data.appearanceOperationId, updated: appearanceUpdates,
        })) return;
        // Pure source/fixture/asset edits can immediately trigger targeted renders for only affected frames
        // while the authoritative topology refresh runs in parallel.
        if (
          parsed.data.verifiedPreviousRevision &&
          isPureSourceChange(parsed.data.changedPaths) &&
          applySourceRevisionFastPath?.(parsed.data.verifiedPreviousRevision, parsed.data.contentRevision)
        ) {
          clearTimeout(debounce);
          debounce = setTimeout(() => void refresh(), 25);
          return;
        }
      }
      clearTimeout(debounce);
      // Watcher already debounces and double-settles project-changed events on disk.
      debounce = setTimeout(() => void refresh(), parsed.success ? 25 : 180);
    }
    const unsubscribe = client.watch(copy, onChange, open => {
      streamOpen = open;
      if (open) {
        setOnline(true);
        if (catchUp) poll();
        catchUp = true;
      }
    });
    const timer = setInterval(() => {
      if (!document.hidden && !streamOpen) {
        catchUp = true;
        poll();
      }
    }, 12000);
    return () => {
      unsubscribe();
      clearInterval(timer);
      clearTimeout(debounce);
      clearTimeout(reviewRefreshTimer.current);
    };
  }, [client, workingCopyId, sourceChanges, refresh, refreshComments, readLiveThread, applyApprovalUpdate, applyTransitionUpdate, applyAppearanceUpdate, applyArtboardEdit, applyNameEdit, applySourceRevisionFastPath, poll, setOnline, currentScope, reviewRefreshTimer]);
  return workflowChanges;
}
