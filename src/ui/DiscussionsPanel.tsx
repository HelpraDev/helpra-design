import { useEffect, useRef, useState } from "react";
import type { Thread } from "../contracts/review.js";
import { DesignClient, errorMessage } from "./api.js";
import { jsonSchema, threadSchema, type Comments as CommentData, type OpenProject } from "./models.js";
import { Badge, Button, Icon, Notice } from "./primitives.js";
import { commentAuthor, commentTime } from "./commentPresentation.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

interface Props {
  client: DesignClient;
  project: OpenProject;
  comments: CommentData | null;
  threadId: string;
  artboardName: (id: string) => string | undefined;
  onOpenThread: (thread: Thread) => void;
  onDrawingHover: (threadId: string | null) => void;
  onRefresh: (thread?: Thread | string) => Promise<boolean>;
  onDeletedThread: (threadId: string) => void;
  onMore: () => Promise<void>;
  onClose: () => void;
}

export function DiscussionsPanel({
  client,
  project,
  comments,
  threadId,
  artboardName,
  onOpenThread,
  onDrawingHover,
  onRefresh,
  onDeletedThread,
  onMore,
  onClose,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const closeRef = useRef<HTMLButtonElement>(null);
  const inFlightRef = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");

  useEffect(() => {
    closeRef.current?.focus();
    return () => onDrawingHover(null);
  }, [onDrawingHover]);

  const allItems = comments?.threads ?? [];
  const openCount = allItems.filter(({ thread }) => thread.status !== "resolved").length;
  const visibleItems = allItems.toSorted((a, b) => {
    const aResolved = a.thread.status === "resolved" ? 1 : 0;
    const bResolved = b.thread.status === "resolved" ? 1 : 0;
    if (aResolved !== bResolved) return aResolved - bResolved;
    return b.thread.updatedAt.localeCompare(a.thread.updatedAt);
  });

  const canResolve = client.can("design_set_comment_status");
  const canDelete = client.can("design_delete_comment");

  function setThreadBusy(id: string, active: boolean) {
    if (active) inFlightRef.current.add(id);
    else inFlightRef.current.delete(id);
    setBusyIds(new Set(inFlightRef.current));
  }

  async function toggleStatus(thread: Thread) {
    if (inFlightRef.current.has(thread.id) || !canResolve) return;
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

  return (
    <aside
      className="inspector-panel discussions-panel"
      aria-label={t("discussionsTitle")}
      data-testid="discussions-panel"
    >
      <header className="minimal-panel-head">
        <div className="discussions-head-title">
          <h2>{t("discussionsTitle")}</h2>
          <Badge>{openCount}</Badge>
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

      <div className="inspector-scroll discussions-scroll">
        {error && <Notice error>{error}</Notice>}
        {visibleItems.length === 0 ? (
          <p className="discussions-empty">{t("noDiscussionsYet")}</p>
        ) : (
          <ul className="discussions-list">
            {visibleItems.map(({ thread }) => {
              const first = thread.messages[0];
              const author = first?.author ?? "human";
              const boardTitle = artboardName(thread.target.artboardId);
              const isSelected = thread.id === threadId;
              const isBusy = busyIds.has(thread.id);
              return (
                <li
                  key={thread.id}
                  className={`discussion-row ${thread.status} ${isSelected ? "selected" : ""}`}
                  data-thread-id={thread.id}
                  onPointerEnter={(event) => {
                    if (event.pointerType !== "touch" && thread.status === "resolved" && thread.drawingGeometry)
                      onDrawingHover(thread.id);
                  }}
                  onPointerLeave={() => onDrawingHover(null)}
                >
                  <div className="discussion-row-head">
                    <button
                      type="button"
                      className="discussion-row-meta"
                      onClick={() => onOpenThread(thread)}
                    >
                      <span className={`comment-avatar ${author}`} aria-hidden="true">
                        {commentAuthor(author)[0]}
                      </span>
                      <strong className="truncate">{commentAuthor(author)}</strong>
                      <time dateTime={first?.createdAt ?? thread.createdAt}>
                        {commentTime(first?.createdAt ?? thread.createdAt)}
                      </time>
                    </button>
                    <div className="discussion-row-actions">
                      {canResolve && (
                        <button
                          type="button"
                          className={`discussion-icon-btn ${thread.status === "resolved" ? "resolved" : ""}`}
                          aria-label={thread.status === "resolved" ? t("reopenDiscussion") : t("resolveDiscussion")}
                          data-tooltip={thread.status === "resolved" ? t("reopenDiscussion") : t("resolveDiscussion")}
                          disabled={isBusy}
                          onClick={(event) => {
                            event.stopPropagation();
                            void toggleStatus(thread);
                          }}
                        >
                          <Icon name={thread.status === "resolved" ? "refresh" : "check"} size={14} />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          className="discussion-icon-btn danger"
                          aria-label={t("deleteDiscussion")}
                          data-tooltip={t("deleteDiscussion")}
                          disabled={isBusy}
                          onClick={(event) => {
                            event.stopPropagation();
                            void deleteThread(thread);
                          }}
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="discussion-row-body"
                    onClick={() => onOpenThread(thread)}
                  >
                    <p className="discussion-row-text">
                      {first?.body ?? ""}
                    </p>
                    <div className="discussion-row-foot">
                      {boardTitle && <span className="truncate">{boardTitle}</span>}
                      {thread.drawingGeometry && (
                        <span className="discussion-drawing-pill">{t("drawingBadge")}</span>
                      )}
                      {thread.messages.length > 1 && (
                        <span className="discussion-replies-count">
                          +{thread.messages.length - 1}
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {comments?.nextCursor && (
          <Button variant="ghost" onClick={() => void onMore()}>
            {t("showMore")}
          </Button>
        )}
      </div>
    </aside>
  );
}
