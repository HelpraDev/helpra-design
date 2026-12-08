import { useCallback, useId, useLayoutEffect, useState } from "react";
import type { CameraStore } from "../cameraStore.js";
import type { RevisionPool } from "./revisionComposerState.js";
import type { useApprovalsPanel } from "./useApprovalsPanel.js";

export type ApprovalControls = Pick<ReturnType<typeof useApprovalsPanel>,
  "client" | "workingCopyId" | "busy" | "error" | "clearError" | "setStatus" | "saveNoteWithDelivery" |
  "displayItems" | "statuses" | "canManageQueue" | "canEdit" | "cancelAdvanceForInlineDraft" | "trackInlineDraft" | "approvalWriteFor">
  & { pool?: RevisionPool };

export function useInlineApproval(cameraStore: CameraStore, dragging: boolean, sceneKey: string, controls: ApprovalControls) {
  const id = useId();
  const [anchor, setAnchor] = useState<{ artboardId: string; button: HTMLButtonElement } | null>(null);
  const dismiss = useCallback(() => setAnchor(null), []);
  const toggle = useCallback((artboardId: string, button: HTMLButtonElement) => {
    controls.clearError();
    setAnchor((opened) => opened?.button === button ? null : { artboardId, button });
  }, [controls.clearError]);

  useLayoutEffect(dismiss, [dragging, sceneKey, controls.canEdit, dismiss]);
  useLayoutEffect(() => {
    if (!anchor) return;
    return cameraStore.subscribe(dismiss);
  }, [anchor, cameraStore, dismiss]);

  return { id, anchor, toggle, dismiss, controls };
}

export type InlineApproval = ReturnType<typeof useInlineApproval>;
