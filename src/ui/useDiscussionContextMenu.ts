import { useRef, type MouseEventHandler } from "react";
import type { Thread } from "../contracts/review.js";
import type { DesignClient } from "./api.js";
import { closedDiscussionCount } from "./commentPresentation.js";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu.js";
import { localized } from "./localizedCopy.js";
import { commentsSchema, threadSchema, type OpenProject } from "./models.js";

const ANCHOR_GAP = 6;
type DiscussionScope = { pageId: string } | { canvasId: string };

async function listClosableThreads(
  client: DesignClient,
  project: OpenProject,
  scope: DiscussionScope,
  signal: AbortSignal,
): Promise<Thread[]> {
  const threads = new Map<string, Thread>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await client.operation(
      "design_list_comments",
      { workingCopyId: project.workingCopyId, ...scope, cursor, status: "active", limit: 200, waitForOriginals: false },
      commentsSchema,
      signal,
    );
    if (result.workingCopyId !== project.workingCopyId || result.contentRevision !== project.contentRevision)
      throw new Error(localized("Ревизия обсуждений изменилась. Обновите проект."));
    for (const { thread } of result.threads) {
      const ownsThread = client.identity?.mode !== "external" || thread.messages[0]?.editable === true;
      if (thread.status !== "resolved" && ownsThread) threads.set(thread.id, thread);
    }
    cursor = result.nextCursor;
    if (cursor && seenCursors.has(cursor)) throw new Error(localized("Повтор курсора обсуждений."));
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return [...threads.values()];
}

interface Options {
  client: DesignClient;
  project: OpenProject;
  pageId: string;
  canvasId: string;
  onRefresh: (thread?: Thread) => Promise<boolean>;
  onNotice: (message: string) => void;
}

export function useDiscussionContextMenu({
  client, project, pageId, canvasId, onRefresh, onNotice,
}: Options): MouseEventHandler<HTMLDivElement> {
  const menu = useContextMenu();
  const pending = useRef<Promise<void> | null>(null);
  const scopeKey = JSON.stringify([project.workingCopyId, project.contentRevision, project.visibilityVersion, pageId, canvasId]);
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;

  async function closeDiscussions(scope: DiscussionScope, threads: Thread[]): Promise<void> {
    onNotice("");
    let closed = 0;
    let needsRefresh = false;
    // The service serializes review mutations per working copy.
    for (const thread of threads) {
      let updated: Thread;
      try {
        updated = await client.operation("design_set_comment_status", {
          workingCopyId: project.workingCopyId,
          threadId: thread.id,
          expectedThreadVersion: thread.threadVersion,
          status: "resolved",
          scope: { ...scope, expectedRevision: project.contentRevision },
        }, threadSchema);
      } catch {
        continue;
      }
      if (updated.id !== thread.id || updated.status !== "resolved") continue;
      closed += 1;
      if (!await onRefresh(updated)) needsRefresh = true;
    }
    if (closed < threads.length) {
      onNotice(localized("Закрыто %1 из %2. Не удалось подтвердить закрытие остальных обсуждений.", closed, threads.length));
      await onRefresh();
      return;
    }
    const message = closedDiscussionCount(closed);
    const refreshed = !needsRefresh || await onRefresh();
    onNotice(refreshed ? message : `${message}. ${localized("Не удалось обновить список обсуждений.")}`);
  }

  function closeAll(scope: DiscussionScope | undefined, threads: Thread[]): void {
    if (!scope || !threads.length || pending.current || currentScope.current !== scopeKey) return;
    pending.current = closeDiscussions(scope, threads).finally(() => { pending.current = null; });
  }

  function action(scope?: DiscussionScope, threads: Thread[] = []): ContextMenuItem {
    return {
      id: "close-discussions",
      label: threads.length ? localized("Закрыть все обсуждения (%1)", threads.length) : localized("Закрыть все обсуждения"),
      icon: "check",
      disabled: threads.length === 0,
      onSelect: () => closeAll(scope, threads),
    };
  }

  async function loadItems(scope: DiscussionScope, signal: AbortSignal): Promise<ContextMenuItem[]> {
    try {
      await pending.current;
      signal.throwIfAborted();
      if (currentScope.current === scopeKey) {
        const threads = await listClosableThreads(client, project, scope, signal);
        if (currentScope.current === scopeKey) return [action(scope, threads)];
      }
    } catch {
      if (!signal.aborted && currentScope.current === scopeKey) onNotice(localized("Не удалось загрузить обсуждения."));
    }
    return [action()];
  }

  return (event) => {
    event.preventDefault();
    const scope = pageId ? { pageId } : canvasId ? { canvasId } : undefined;
    const anchor = event.currentTarget.getBoundingClientRect();
    menu?.open({
      x: event.clientX || anchor.left,
      y: anchor.bottom + ANCHOR_GAP,
      items: [action()],
      loadItems: scope && client.can("design_set_comment_status") ? signal => loadItems(scope, signal) : undefined,
    });
  };
}
