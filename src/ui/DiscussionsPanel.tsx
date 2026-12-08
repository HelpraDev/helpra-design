import { Badge as UiBadge, Button as UiButton, Selectable } from "@helpra/ui/primitives";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Thread } from "../contracts/review.js";
import { DesignClient, errorMessage } from "./api.js";
import { jsonSchema, threadSchema, type OpenProject } from "./models.js";
import { IconButton, Badge, Button, Icon, Notice } from "./primitives.js";
import { commentAuthor, commentAuthorInitial, discussionTime } from "./commentPresentation.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { commentPoolCopy } from "./commentPoolCopy.js";
import { CommentPoolThreadButton } from "./CommentPoolControls.js";
import { isSentComment, useCommentDeliveryStatuses } from "./CommentDeliveryStatus.js";
import type { CommentPool } from "./useCommentPool.js";
import { useScrollFade } from "./useScrollFade.js";
import { ResolvedDiscussions } from "./ResolvedDiscussions.js";
import type { CommentEntry, DiscussionComments } from "./commentState.js";

interface Props {
  client: DesignClient;
  project: OpenProject;
  comments: DiscussionComments | null;
  pool?: CommentPool;
  poolOnly?: boolean;
  threadId: string;
  artboardName: (id: string) => string | undefined;
  onOpenThread: (thread: Thread) => void;
  onThreadHover: (threadId: string | null) => void;
  onRefresh: (thread?: Thread | string) => Promise<boolean>;
  onDeletedThread: (threadId: string) => void;
  onMore: (more?: boolean) => Promise<void>;
  onClose: () => void;
}

function DiscussionPoolAction({ thread, client, workingCopyId, pool }: {
  thread: Thread; client: DesignClient; workingCopyId: string; pool: CommentPool;
}) {
  const action = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = action.current;
    if (!node) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      setSeen(true);
      observer.disconnect();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const messageId = thread.messages[0]?.id;
  const sentInPool = pool.wasSent(thread.id);
  const { items } = useCommentDeliveryStatuses(client, workingCopyId, seen && !sentInPool ? thread.id : undefined, { messageId });
  const sent = sentInPool || items.some(item => item.messageId === messageId && isSentComment(item.dispatch));
  return <span className="discussion-pool-action" ref={action}>
    <CommentPoolThreadButton pool={pool} thread={thread} sent={sent} />
  </span>;
}

function focusUnavailable(element: Element) {
  return !element.isConnected || Boolean(element.closest("[inert], [hidden], :disabled"));
}

export function DiscussionsPanel({
  client,
  project,
  comments,
  pool,
  poolOnly,
  threadId,
  artboardName,
  onOpenThread,
  onThreadHover,
  onRefresh,
  onDeletedThread,
  onMore,
  onClose,
}: Props) {
  const { language, t } = useWorkbenchLanguage();
  const copy = commentPoolCopy[language];
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const archiveSection = useRef<HTMLElement>(null);
  const archiveToggle = useRef<HTMLButtonElement>(null);
  const archiveWasShown = useRef(false);
  const archiveFocusedElement = useRef<Element>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRowFocus = useRef<{ origin: Element; id: string; nextId: string | null; previousId: string | null }>(null);
  const pendingArchiveFocus = useRef<{ id: string; fallback: HTMLButtonElement | null }>(null);
  const statusFocus = useRef<{ id: string; from: Thread["status"]; origin: HTMLButtonElement }>(null);
  useScrollFade(scrollRef, { bothEdges: true });
  const inFlightRef = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");

  useEffect(() => {
    closeRef.current?.focus();
    return () => onThreadHover(null);
  }, [onThreadHover, poolOnly]);

  const allItems = (comments?.threads ?? []).toSorted((a, b) => b.thread.updatedAt.localeCompare(a.thread.updatedAt));
  const activeItems = allItems.filter(({ thread }) => thread.status !== "resolved");
  const resolvedItems = allItems.filter(({ thread }) => thread.status === "resolved");
  const resolvedCount = comments?.resolvedCount ?? resolvedItems.length;
  // An interrupted list can retain its cursor after the request has settled.
  const showArchive = !poolOnly && (resolvedCount > 0 || Boolean(comments?.activeListLoading && archiveWasShown.current));
  const selectedResolvedId = resolvedCount > 0 && resolvedItems.some(({ thread }) => thread.id === threadId) ? threadId : "";
  const visibleItems = poolOnly ? activeItems.filter(({ thread }) => pool?.hasThread(thread.id)) : activeItems;

  useLayoutEffect(() => {
    const cancelArchiveMove = () => { pendingArchiveFocus.current = null; };
    // A removed or disabled control can lose focus without a new focus target.
    const trackFocus = ({ target }: FocusEvent) => {
      if (!(target instanceof Element) || target === document.body || target === document.documentElement) return;
      cancelArchiveMove();
      archiveFocusedElement.current = archiveSection.current?.contains(target) ? target : null;
      const activeRow = target.closest(".discussion-row:not(.resolved)");
      const id = activeRow?.getAttribute("data-thread-id");
      activeRowFocus.current = activeRow && id && scrollRef.current?.contains(activeRow) ? {
        origin: target, id, nextId: activeRow.nextElementSibling?.getAttribute("data-thread-id") ?? null,
        previousId: activeRow.previousElementSibling?.getAttribute("data-thread-id") ?? null,
      } : null;
      if (statusFocus.current?.origin !== target) statusFocus.current = null;
    };
    const trackPointer = ({ target }: PointerEvent) => {
      cancelArchiveMove();
      if (target instanceof Element && panelRef.current?.contains(target) &&
        target.closest("button, a, input, textarea, select, [tabindex]")) return;
      archiveFocusedElement.current = null;
      activeRowFocus.current = null;
      statusFocus.current = null;
    };
    document.addEventListener("focusin", trackFocus, true);
    document.addEventListener("pointerdown", trackPointer, true);
    document.addEventListener("keydown", cancelArchiveMove, true);
    return () => {
      document.removeEventListener("focusin", trackFocus, true);
      document.removeEventListener("pointerdown", trackPointer, true);
      document.removeEventListener("keydown", cancelArchiveMove, true);
    };
  }, []);
  useLayoutEffect(() => {
    archiveWasShown.current = showArchive;
  }, [showArchive]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    const focusLost = !focused || focused === document.body || focused === document.documentElement;
    const findRowButton = (id: string | null) => {
      const row = id && scrollRef.current?.querySelector(`.discussion-row[data-thread-id="${CSS.escape(id)}"]`);
      return row && !row.closest("[inert]") ? row.querySelector<HTMLButtonElement>(".discussion-row-body") : null;
    };
    const waitingForArchive = pendingArchiveFocus.current;
    if (waitingForArchive && resolvedCount > 0 && archiveToggle.current &&
        (focusLost || focused === waitingForArchive.fallback)) {
      pendingArchiveFocus.current = null;
      (findRowButton(waitingForArchive.id) ?? archiveToggle.current).focus();
      return;
    }
    const change = statusFocus.current;
    const thread = change && comments?.threads.find(item => item.thread.id === change.id)?.thread;
    const archivePending = showArchive && (resolvedCount === 0 || comments?.recountRequired);
    if (change && thread && thread.status !== change.from && !(change.from === "resolved" && archivePending)) {
      statusFocus.current = null;
      if ((change.from !== "resolved" || showArchive) &&
          (thread.status !== "resolved" || archiveToggle.current) &&
          (focused === change.origin || (focusLost && focusUnavailable(change.origin)))) {
        (findRowButton(thread.id) ?? archiveToggle.current ?? closeRef.current)?.focus();
        return;
      }
    }
    if (!focusLost) return;
    const lostActiveRow = activeRowFocus.current;
    if (lostActiveRow && focusUnavailable(lostActiveRow.origin)) {
      activeRowFocus.current = null;
      const moved = resolvedItems.some(({ thread }) => thread.id === lostActiveRow.id);
      const fallback = findRowButton(lostActiveRow.id) ?? (moved ? archiveToggle.current : null) ??
        findRowButton(lostActiveRow.nextId) ?? findRowButton(lostActiveRow.previousId) ??
        archiveToggle.current ?? closeRef.current;
      fallback?.focus();
      // A count refresh can still be in flight when the row moves out of the active list.
      const waitingId = moved ? lostActiveRow.id : waitingForArchive?.id;
      if (!poolOnly && !archiveToggle.current && waitingId)
        pendingArchiveFocus.current = { id: waitingId, fallback };
      return;
    }
    if (!archiveFocusedElement.current || !focusUnavailable(archiveFocusedElement.current)) return;
    const toggle = archiveToggle.current;
    if (toggle) {
      if (statusFocus.current?.from === "resolved") statusFocus.current.origin = toggle;
      toggle.focus();
      return;
    }
    // The active list may change in the same commit that removes the archive.
    archiveFocusedElement.current = null;
    const lastActive = scrollRef.current?.querySelector<HTMLButtonElement>(
      ":scope > .discussions-list > .discussion-row:last-child .discussion-row-body",
    );
    (lastActive ?? closeRef.current)?.focus();
  });

  const canResolve = client.can("design_set_comment_status");
  const canDelete = client.can("design_delete_comment");

  function setThreadBusy(id: string, active: boolean) {
    if (active) inFlightRef.current.add(id);
    else inFlightRef.current.delete(id);
    setBusyIds(new Set(inFlightRef.current));
  }

  async function toggleStatus(thread: Thread, origin?: HTMLButtonElement) {
    if (inFlightRef.current.has(thread.id) || !canResolve) return;
    if (origin) statusFocus.current = { id: thread.id, from: thread.status, origin };
    setThreadBusy(thread.id, true);
    setError("");
    try {
      const nextStatus = thread.status === "resolved" ? "open" : "resolved";
      const updated = await client.operation(
        "design_set_comment_status",
        {
          workingCopyId: project.workingCopyId,
          threadId: thread.id,
          expectedThreadVersion: thread.threadVersion,
          status: nextStatus,
        },
        threadSchema,
      );
      await onRefresh(updated);
    } catch (reason) {
      if (statusFocus.current?.id === thread.id) statusFocus.current = null;
      setError(errorMessage(reason));
    } finally {
      setThreadBusy(thread.id, false);
    }
  }

  async function deleteThread(thread: Thread) {
    if (inFlightRef.current.has(thread.id) || !canDelete) return;
    setThreadBusy(thread.id, true);
    setError("");
    try {
      await client.operation(
        "design_delete_comment",
        {
          workingCopyId: project.workingCopyId,
          threadId: thread.id,
          expectedThreadVersion: thread.threadVersion,
        },
        jsonSchema,
      );
      onDeletedThread(thread.id);
      await onRefresh(thread.id);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setThreadBusy(thread.id, false);
    }
  }

  function discussionList(items: CommentEntry[]) {
    return (
      <ul className="discussions-list">
        {items.map(({ thread }) => {
          const first = thread.messages[0];
          const author = first?.author ?? "human";
          const boardTitle = artboardName(thread.target.artboardId);
          const isSelected = thread.id === threadId;
          const isBusy = busyIds.has(thread.id);
          return (
            <Selectable as="li" variant="block" selected={isSelected} ariaMode="none"
              key={thread.id}
              className={`discussion-row ${thread.status} ${isSelected ? "selected" : ""}`}
              data-thread-id={thread.id}
              data-comment-pool-menu={pool?.canToggle(thread) || pool?.hasThread(thread.id) ? "" : undefined}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") onThreadHover(thread.id);
              }}
              onPointerLeave={() => onThreadHover(null)}
            >
              <div className="discussion-row-head">
                <UiButton variant="ghost" size="sm"
                  type="button"
                  className="discussion-row-meta"
                  onClick={() => onOpenThread(thread)}
                >
                  <span className={`comment-avatar initials-avatar ${author}`} aria-hidden="true">
                    <span>{commentAuthorInitial(first)}</span>
                  </span>
                  <strong className="comment-author truncate">{commentAuthor(first)}</strong>
                  <time dateTime={first?.createdAt ?? thread.createdAt}>
                    {discussionTime(first?.createdAt ?? thread.createdAt)}
                  </time>
                </UiButton>
                <div className="discussion-row-actions">
                  {pool?.canToggle(thread) && (
                    <DiscussionPoolAction thread={thread} client={client} workingCopyId={project.workingCopyId} pool={pool} />
                  )}
                  {canResolve && (
                    <IconButton size="sm"
                      type="button"
                      className={`discussion-icon-btn ${thread.status === "resolved" ? "resolved" : ""}`}
                      aria-label={thread.status === "resolved" ? t("reopenDiscussion") : t("resolveDiscussion")}
                      data-tooltip={thread.status === "resolved" ? t("reopenDiscussion") : t("resolveDiscussion")}
                      aria-disabled={isBusy || undefined}
                      onClick={(event) => {
                        event.stopPropagation();
                        const focused = event.currentTarget === document.activeElement;
                        void toggleStatus(thread, focused ? event.currentTarget : undefined);
                      }} icon={<Icon name={thread.status === "resolved" ? "refresh" : "check"} size={14} />} />
                  )}
                  {canDelete && (
                    <IconButton size="sm"
                      type="button"
                      className="discussion-icon-btn danger"
                      aria-label={t("deleteDiscussion")}
                      data-tooltip={t("deleteDiscussion")}
                      aria-disabled={isBusy || undefined}
                      onClick={(event) => {
                        event.stopPropagation();
                        void deleteThread(thread);
                      }} icon={<Icon name="trash" size={14} />} />
                  )}
                </div>
              </div>
              <UiButton variant="ghost" size="sm"
                type="button"
                className="discussion-row-body"
                onClick={() => onOpenThread(thread)}
              >
                <p className="discussion-row-text">
                  {first?.body ?? ""}
                </p>
                <div className="discussion-row-foot">
                  {pool?.hasThread(thread.id) && <Badge tone="accent">{copy.queued}</Badge>}
                  {boardTitle && <span className="truncate">{boardTitle}</span>}
                  {thread.drawingGeometry && (
                    <UiBadge size="sm" tone="accent" className="discussion-drawing-pill">{t("drawingBadge")}</UiBadge>
                  )}
                  {thread.messages.length > 1 && (
                    <span className="discussion-replies-count">
                      +{thread.messages.length - 1}
                    </span>
                  )}
                </div>
              </UiButton>
            </Selectable>
          );
        })}
      </ul>
    );
  }

  return (
    <aside
      ref={panelRef}
      className="inspector-panel discussions-panel"
      aria-label={t("discussionsTitle")}
      data-testid="discussions-panel"
    >
      <header className="minimal-panel-head scroll-fade-head">
        <div className="discussions-head-title">
          <h2>{t("discussionsTitle")}</h2>
          <Badge>{poolOnly ? copy.queued + ' · ' + (pool?.count ?? 0) : activeItems.length}</Badge>
        </div>
        <Button
          ref={closeRef}
          variant="ghost"
          icon="close"
          aria-label={t("closePanel")}
          onClick={() => {
            onClose();
            document
              .querySelector<HTMLButtonElement>(`[aria-label="${t("allComments")}"]`)
              ?.focus();
          }}
        />
      </header>

      <div className="inspector-scroll discussions-scroll scroll-fade" ref={scrollRef}>
        {error && <Notice error>{error}</Notice>}
        {visibleItems.length ? (
          discussionList(visibleItems)
        ) : (poolOnly || (comments && !comments.nextCursor && !resolvedCount)) && (
          <p className="discussions-empty">{poolOnly ? copy.empty : t("noDiscussionsYet")}</p>
        )}
        {showArchive && (
          <ResolvedDiscussions count={resolvedCount} selectedId={selectedResolvedId} list={comments?.resolvedList} onMore={onMore}
            sectionRef={archiveSection} toggleRef={archiveToggle}>
            {resolvedCount > 0 && resolvedItems.length > 0 && discussionList(resolvedItems)}
          </ResolvedDiscussions>
        )}
      </div>
    </aside>
  );
}
