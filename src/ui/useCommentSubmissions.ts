import { browserUuid } from '../shared/browser-uuid.js';
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import type { ReviewImage, ReviewImageInput } from "../contracts/review-image.js";
import type { CommentDeliveryMode } from "./CommentDeliveryActions.js";
import type { OpenProject } from "./models.js";
import { canOpenCreatedComment, type CommentPresentation } from "./commentState.js";
import type { CommentSaveAttempt } from "./useCommentCreation.js";

export interface CommentDraft {
  body: string;
  capture: boolean;
  deliveryMode: CommentDeliveryMode;
  target: Anchor;
  record: RenderRecord;
  scroll: { x: number; y: number };
  scope: ChangeScope;
  attachments: ReviewImage[];
  inlineRegion?: { id: string; image: ReviewImageInput };
  saveAttempt?: CommentSaveAttempt;
}

export interface CommentSubmission {
  saved(thread: Thread): void;
}

interface CreatedCommentPopup {
  threadId: string;
  key: string;
  mode: CommentDeliveryMode;
}

export function useCommentSubmissions(project: Pick<OpenProject, "projectId" | "workingCopyId">, generation: RefObject<number>, presentation: CommentPresentation,
  reconcile: (thread: Thread) => boolean, onOpen: (thread: Thread) => void) {
  const [items, setItems] = useState<Array<{ id: string; draft: CommentDraft; error?: string }>>([]);
  const scope = useMemo(() => ({ active: true }), [project.workingCopyId, project.projectId]);
  const latest = useRef({ scope, presentation, reconcile, onOpen });
  latest.current = { scope, presentation, reconcile, onOpen };
  const submissionSerial = useRef(0);
  const createdPopup = useRef<CreatedCommentPopup | undefined>(undefined);
  useLayoutEffect(() => {
    if (createdPopup.current?.threadId !== presentation.threadId) createdPopup.current = undefined;
  }, [scope, presentation.threadId, presentation.pageId, presentation.canvasId, presentation.visible]);
  useLayoutEffect(() => {
    scope.active = true;
    return () => { scope.active = false; };
  }, [scope]);

  function dismiss(id: string) {
    setItems(current => current.filter(item => item.id !== id));
  }

  function beginSave(key: string, mode: CommentDeliveryMode, consumeDraft: () => void,
    canOpenDraft: () => boolean = () => true): CommentSubmission & { isCurrent(): boolean } {
    const serial = ++submissionSerial.current;
    const submitted = { ...presentation, generation: generation.current };
    function isCurrent() {
      const current = latest.current;
      return scope.active && current.scope === scope && serial === submissionSerial.current &&
        canOpenCreatedComment(submitted, { ...current.presentation, generation: generation.current });
    }
    return {
      isCurrent,
      saved(thread: Thread) {
        const current = latest.current;
        if (!scope.active || current.scope !== scope) return;
        const shouldOpen = current.reconcile(thread) && isCurrent() && canOpenDraft();
        consumeDraft();
        if (shouldOpen) {
          createdPopup.current = { threadId: thread.id, key, mode };
          current.onOpen(thread);
        }
      },
    };
  }

  function begin(draft: CommentDraft, key: string, consumeDraft: () => void) {
    const id = browserUuid();
    const { saved, isCurrent } = beginSave(key, draft.deliveryMode, consumeDraft);
    setItems(current => [...current, { id, draft }]);
    return {
      saved: (thread: Thread) => {
        saved(thread);
        dismiss(id);
      },
      failed: (error: string) => {
        if (isCurrent()) dismiss(id);
        else setItems(current => current.map(item => item.id === id ? { ...item, error } : item));
      },
    };
  }

  return { items, begin, beginSave, dismiss, createdPopup: createdPopup.current };
}
