import { useEffect, useMemo, useState } from "react";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import type { OpenProject } from "./models.js";

export interface CommentDraft {
  body: string;
  capture: boolean;
  target: Anchor;
  record: RenderRecord;
  scroll: { x: number; y: number };
  scope: ChangeScope;
}

export interface CommentSubmission {
  saved(): void;
  failed(error: string): void;
}

export function useCommentSubmissions(project: OpenProject, refresh: (thread: Thread) => Promise<boolean>) {
  const [items, setItems] = useState<Array<{ id: string; draft: CommentDraft; error?: string }>>([]);
  const scope = useMemo(() => ({ active: true }), [project.workingCopyId, project.contentRevision]);
  useEffect(() => {
    scope.active = true;
    return () => { scope.active = false; };
  }, [scope]);

  function dismiss(id: string) {
    setItems(current => current.filter(item => item.id !== id));
  }

  function begin(draft: CommentDraft): CommentSubmission {
    const id = crypto.randomUUID();
    setItems(current => [...current, { id, draft }]);
    return {
      saved: () => dismiss(id),
      failed: error => setItems(current => current.map(item => item.id === id ? { ...item, error } : item)),
    };
  }

  function created(thread: Thread) {
    if (scope.active) void refresh(thread);
  }

  return { items, begin, dismiss, created };
}
