import { Button as UiButton } from "@helpra/ui/primitives";
import { publicSandbox } from "./publicSandbox.js";
import { localized } from "./localizedCopy.js";
import { CommentDeliveryStatus, isSentComment, useCommentDeliveryStatuses } from "./CommentDeliveryStatus.js";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { Thread } from "../contracts/review.js";
import { blocksReplyDelivery } from "../shared/agent-dispatch.js";
import { useAgentDelivery } from "./agentDelivery.js";
import { DesignClient, errorMessage } from "./api.js";
import {
  captureSchema,
  jsonSchema,
  threadSchema,
  shortRevision,
  type OpenProject,
} from "./models.js";
import { IconButton, Badge, Button, Icon, Notice } from "./primitives.js";
import { ReviewAttachmentGallery } from "./ReviewAttachments.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { CommentEvidence } from "./CommentEvidence.js";
import { ScopeSummary } from "./ScopeEditor.js";
import { statusLabel } from "./commentLabels.js";
import { DrawingSnapshot } from "./drawing/DrawingSnapshot.js";
import { CommentTextarea } from "./CommentTextarea.js";
import { submitCommentOnEnter } from "./submitCommentOnEnter.js";
import { CommentPoolThreadButton } from "./CommentPoolControls.js";
import type { CommentDeliveryMode } from "./CommentDeliveryActions.js";
import { commentPoolCopy } from "./commentPoolCopy.js";
import { ThreadReplyComposer } from "./ThreadReplyComposer.js";
import type { CommentPool, CommentPoolStatus } from "./useCommentPool.js";
import type { ThreadReply } from "./useThreadReplyDrafts.js";
import {
  commentAuthor,
  commentAuthorInitial,
  commentBoardLabel,
  commentTime,
  discussionTime,
  replyCount,
} from "./commentPresentation.js";

export function ThreadDetail({
  client,
  project,
  thread,
  reply,
  pool,
  poolStatus,
  anchorStatus,
  creationMode,
  artboardName,
  onRefresh,
  onDeleted,
  onClose,
}: {
  client: DesignClient;
  project: OpenProject;
  thread: Thread;
  reply: ThreadReply;
  pool?: CommentPool;
  poolStatus: CommentPoolStatus;
  anchorStatus?: string;
  creationMode?: CommentDeliveryMode;
  artboardName?: (id: string) => string | undefined;
  onRefresh: (thread?: Thread | string) => Promise<boolean>;
  onDeleted?: () => void;
  onClose: () => void;
}) {
  const { language, t } = useWorkbenchLanguage();
  const delivery = useAgentDelivery(client, project.workingCopyId, true, { poll: client.can("design_reply_comment") });
  const board = artboardName?.(thread.target.artboardId) ?? t("unknownBoard");
  const poolSentIds = thread.messages.flatMap((message, index) =>
    poolStatus.wasSent(thread.id, index ? message.id : undefined) ? [message.id] : []);
  const statuses = useCommentDeliveryStatuses(client, project.workingCopyId, thread.id, { messages: thread.messages, poolSentIds });
  const [contextOpen, setContextOpen] = useState(false);
  const [actionBusy, setBusy] = useState(false);
  const busy = actionBusy || reply.draft.pending;
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<{ id: string; body: string; version: number } | null>(null);

  const scope = useMemo(() => ({ active: true }), [project.workingCopyId, project.contentRevision, thread.id]);
  useEffect(() => {
    scope.active = true;
    setBusy(false);
    setError("");
    setEditing(null);
    return () => { scope.active = false; };
  }, [scope]);
  const discussionUrl = new URL(location.pathname, location.origin);
  discussionUrl.search = new URLSearchParams({
    workingCopyId: project.workingCopyId,
    artboardId: thread.target.artboardId,
    threadId: thread.id,
  }).toString();

  async function change(status: "open" | "resolved") {
    if (busy || !client.can("design_set_comment_status")) return;
    setBusy(true);
    setError("");
    try {
      const updated = await client.operation(
        "design_set_comment_status",
        {
          workingCopyId: project.workingCopyId,
          threadId: thread.id,
          expectedThreadVersion: thread.threadVersion,
          status,
        },
        threadSchema,
      );
      if (!scope.active) return;
      if (!await onRefresh(updated) && scope.active) setError(localized("Изменение сохранено, но список обсуждений не обновлён. Обновите обсуждения перед продолжением."));
    } catch (reason) {
      if (scope.active) setError(errorMessage(reason));
    } finally {
      if (scope.active) setBusy(false);
    }
  }

  async function editMessage(event: FormEvent) {
    event.preventDefault();
    if (busy || !editing || !client.can("design_reply_comment")) return;
    setBusy(true);
    setError("");
    try {
      const saved = await client.operation("design_reply_comment", {
        workingCopyId: project.workingCopyId,
        threadId: thread.id,
        expectedThreadVersion: editing.version,
        editMessageId: editing.id,
        body: editing.body,
      }, threadSchema);
      if (!scope.active) return;
      setEditing(null);
      if (!await onRefresh(saved) && scope.active) setError(localized("Изменение сохранено, но список обсуждений не обновлён. Обновите обсуждения перед продолжением."));
    } catch (reason) {
      if (scope.active) setError(errorMessage(reason));
    } finally {
      if (scope.active) setBusy(false);
    }
  }

  async function deleteThread() {
    if (busy || !client.can("design_delete_comment")) return;
    setBusy(true);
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
      reply.clear();
      if (scope.active) onDeleted?.();
      await onRefresh(thread.id);
    } catch (reason) {
      if (scope.active) setError(errorMessage(reason));
    } finally {
      if (scope.active) setBusy(false);
    }
  }

  async function capture(mode: "original" | "current") {
    setBusy(true);
    setError("");
    try {
      const image = await client.operation(
        "design_screenshot_comment",
        {
          workingCopyId: project.workingCopyId,
          threadId: thread.id,
          mode,
        },
        captureSchema,
      );
      await client.download(image.resource.url, `${thread.id}-${mode}.png`);
    } catch (reason) {
      if (scope.active) setError(errorMessage(reason));
    } finally {
      if (scope.active) setBusy(false);
    }
  }

  const observation = thread.observed;
  const ownsThread = client.identity?.mode !== "external" || thread.messages[0]?.editable === true;
  const drawingLayer = thread.drawingGeometry?.layers.find(layer => layer.artboardId === thread.target.artboardId);
  const [first, ...replies] = thread.messages;
  if (!first) return null;
  const dispatches = new Map(statuses.items.map(({ messageId, dispatch }) => [messageId, dispatch]));
  function deliveryConfirmed(message: Thread["messages"][number]) {
    const dispatch = dispatches.get(message.id);
    return Boolean(poolStatus.wasSent(thread.id, message === first ? undefined : message.id) || dispatch && isSentComment(dispatch));
  }

  function canQueueMessage(message: Thread["messages"][number]) {
    if (deliveryConfirmed(message)) return false;
    const dispatch = dispatches.get(message.id);
    return !dispatch || !blocksReplyDelivery(dispatch);
  }

  function renderMessage(message: Thread["messages"][number]) {
    const dispatch = dispatches.get(message.id);
    const isReply = message !== first;
    const replyId = isReply ? message.id : undefined;
    const poolSending = !deliveryConfirmed(message) && pool?.isSending(thread.id, replyId);
    const canEdit = message.editable && client.can("design_reply_comment") && editing?.id !== message.id;
    return (
      <div className={`message ${message.author}`} data-message-id={message.id}>
        {(isReply || canEdit) && (
          <div className="message-heading">
            {isReply && <>
              <strong className="comment-author">{commentAuthor(message)}</strong>
              <time dateTime={message.createdAt}>{commentTime(message.createdAt)}</time>
            </>}
            {canEdit && (
              <Button variant="ghost" icon="pencil" aria-label={t("editComment")}
                data-tooltip={t("editComment")} disabled={busy}
                onClick={() => setEditing({ id: message.id, body: message.body, version: thread.threadVersion })} />
            )}
          </div>
        )}
        {editing?.id === message.id ? (
          <form data-review-composer onSubmit={(event) => void editMessage(event)}>
            <label className="comment-message-input">
              <span className="comment-sr-only">{t("editComment")}</span>
              <CommentTextarea sizing="reply" autoFocus maxLength={100000} value={editing.body}
                onKeyDown={submitCommentOnEnter}
                onChange={(event) => setEditing({ ...editing, body: event.target.value })} />
            </label>
            <div className="comment-compose-actions">
              <Button disabled={busy} onClick={() => setEditing(null)}>{t("cancel")}</Button>
              <Button type="submit" variant="primary" disabled={busy || !editing.body.trim() && !message.attachments?.length}>{t("save")}</Button>
            </div>
          </form>
        ) : message.body && <p>{message.body}</p>}
        <ReviewAttachmentGallery attachments={message.attachments} />
        {!publicSandbox && <CommentDeliveryStatus client={client} workingCopyId={project.workingCopyId}
          threadId={thread.id} messageId={message.id} dispatch={dispatch} onRetry={statuses.reload} poolSending={poolSending}
          poolBlocksRetry={isReply && pool ? () => pool.blocksReply(thread.id, message.id) : undefined} />}
        {!isReply && (creationMode === "save" || creationMode === "pool") &&
          !dispatch && !pool?.has(thread.id) && !deliveryConfirmed(message) && !poolSending &&
          <div className="comment-delivery-status" data-delivery-status="saved">
            <small role="status">{commentPoolCopy[language].saved}</small>
          </div>}
        {pool?.has(thread.id, replyId) && !poolSending && (
          <div className="comment-pool-message"><Badge tone="accent">{commentPoolCopy[language].queued}</Badge></div>
        )}
      </div>
    );
  }

  const resolved = thread.status === "resolved";
  const statusAction = resolved ? t("reopenThread")
    : thread.status === "addressed" ? localized("Принять исправление") : t("resolveThread");
  const closeLabel = localized("Закрыть комментарий");
  const footerMessages = pool ? thread.messages.flatMap((message, index) => {
    const replyId = index ? message.id : undefined;
    return message.author === "human" && canQueueMessage(message) && pool.canToggle(thread, replyId) ? [replyId] : [];
  }) : [];
  const footerActions = <>
    <CommentPoolThreadButton pool={pool} thread={thread} footerMessages={footerMessages} />
    {ownsThread && client.can("design_set_comment_status") && (
      <IconButton size="sm" type="button" className={`discussion-icon-btn thread-status-toggle${resolved ? " resolved" : ""}`}
        aria-label={statusAction} data-tooltip={statusAction} disabled={busy}
        onClick={() => void change(resolved ? "open" : "resolved")} icon={<Icon name="check" size={14} />} />
    )}
    {ownsThread && client.can("design_delete_comment") && (
      <IconButton size="sm" type="button" className="discussion-icon-btn danger"
        aria-label={t("deleteThread")} data-tooltip={t("deleteThread")}
        disabled={busy} onClick={() => void deleteThread()} icon={<Icon name="trash" size={14} />} />
    )}
  </>;
  return (
    <article className="thread-detail" data-thread-id={thread.id}>
      <header className="thread-detail-heading" data-comment-drag-handle="">
        <UiButton variant="ghost" size="sm" type="button" className="thread-detail-meta"
          aria-label={localized("Контекст и проверка")} aria-expanded={contextOpen}
          data-tooltip={localized("Контекст и проверка")} onClick={() => setContextOpen(!contextOpen)}>
          <span className={`comment-avatar initials-avatar ${first.author}`} aria-hidden="true">
            <span>{commentAuthorInitial(first)}</span>
          </span>
          <span className="thread-detail-byline">
            <strong className="comment-author">{commentAuthor(first)}</strong>
            <span className="truncate" data-tooltip={board}>
              <time dateTime={first.createdAt}>{discussionTime(first.createdAt)}</time>
              {" · "}{commentBoardLabel(board)}
            </span>
          </span>
        </UiButton>
        <Button variant="ghost" icon="close" className="thread-close"
          aria-label={closeLabel} data-tooltip={closeLabel} onClick={onClose} />
      </header>
      {anchorStatus && anchorStatus !== "exact" && (
        <Notice>
          {anchorStatus === "missing"
            ? localized("Цель удалена или недоступна. Обсуждение сохранено.")
            : localized("Привязка требует проверки. Цель не будет заменена автоматически.")}
        </Notice>
      )}
      <ol className="thread-primary-message"><li>{renderMessage(first)}</li></ol>
      {replies.length > 0 && (
        <ol className="thread-replies">
          {replies.map(message => <li key={message.id}>{renderMessage(message)}</li>)}
        </ol>
      )}
      {"kind" in observation && drawingLayer && <DrawingSnapshot observation={observation} layer={drawingLayer} />}
      <ThreadReplyComposer key={thread.id} client={client} workingCopyId={project.workingCopyId}
        thread={thread} reply={reply} delivery={delivery} pool={pool} actionBusy={actionBusy} scope={scope}
        onRefresh={onRefresh} reloadStatuses={statuses.reload} footerActions={footerActions}>
        {contextOpen && (
          <div className="comment-advanced-content">
            <small className="mono">
              <a href={discussionUrl.href} data-tooltip={localized("Ссылка на обсуждение")}>{thread.messages[0]?.body ?? t("unknownThread")}</a> · v{thread.threadVersion}
            </small>
            <Badge tone={thread.status === "resolved" ? "success" : thread.status === "addressed" ? "accent" : "neutral"}>
              {statusLabel[thread.status]}
            </Badge>
            <small>{replyCount(thread.messages.length - 1)}</small>
            {ownsThread && client.can("design_set_comment_status") && thread.status === "addressed" && (
              <Button variant="ghost" disabled={busy} onClick={() => void change("open")}>
                {localized("Вернуть в работу")}
              </Button>
            )}
            <ScopeSummary scope={thread.changeScope} artboardName={artboardName} />
            <p className="muted">
              {localized("Цель:") + " "}{board}
              {thread.target.nodeId
                ? ` / ${thread.target.nodeId}`
                : localized(" / Область макета")}
              {thread.target.instanceId ? ` / ${thread.target.instanceId}` : ""}
            </p>
            {thread.target.hints?.text && <p>{thread.target.hints.text}</p>}
            <dl className="property-list">
              <dt>{localized("Ревизия")}</dt>
              <dd>{shortRevision(thread.observed.contentRevision)}</dd>
              {thread.observed.renderId && <><dt>{localized("Рендер")}</dt><dd>{thread.observed.renderId}</dd></>}
              <dt>{localized("Сценарий")}</dt>
              <dd>{thread.observed.scenario === "default" ? t("default") : thread.observed.scenario}</dd>
              <dt>{localized("Прокрутка")}</dt>
              <dd>
                {thread.observed.scroll.x}, {thread.observed.scroll.y}
              </dd>
            </dl>
            {thread.requirements?.length ? (
              <dl className="property-list">
                {thread.requirements.map((requirement, index) => (
                  <div key={`${requirement.property}-${index}`}>
                    <dt>{requirement.property}</dt>
                    <dd>{JSON.stringify(requirement.value)}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {thread.addressed && (
              <>
                <div className="addressed-evidence">
                  <div className="eyebrow">{localized("Результат агента")}</div>
                  <p>{thread.addressed.summary}</p>
                  <dl className="property-list">
                    <dt>{localized("Ревизия")}</dt>
                    <dd>{shortRevision(thread.addressed.contentRevision)}</dd>
                    <dt>{localized("Проверка")}</dt>
                    <dd>{thread.addressed.validationId}</dd>
                    <dt>{localized("Снимки")}</dt>
                    <dd>{thread.addressed.captureIds.join(", ") || localized("Нет")}</dd>
                  </dl>
                  {thread.addressed.limitations.map((limitation) => (
                    <Notice key={limitation}>{limitation}</Notice>
                  ))}
                  {thread.addressed.contentRevision !==
                    project.contentRevision && (
                    <Notice>
                      {localized("После этой проверки исходники изменились. Сравните с текущей ревизией.")}</Notice>
                  )}
                </div>
                <CommentEvidence
                  client={client}
                  workingCopyId={project.workingCopyId}
                  threadId={thread.id}
                  threadVersion={thread.threadVersion}
                />
              </>
            )}
            <div className="capture-provenance">
              {thread.originalCapture ? (
                <>
                  <Badge>
                    {thread.originalCapture.mode === "scenario-replay"
                      ? localized("Сохранённый снимок сценария")
                      : localized("Сохранённое состояние макета")}
                  </Badge>
                  {thread.originalCapture.mode === "scenario-replay" && (
                    <small>{localized("Интерактивное состояние вкладки не сохранено")}</small>
                  )}
                </>
              ) : thread.originalCapturePending ? <Badge>{localized("Снимок запрошен")}</Badge> : (
                <Badge tone="warning">{localized("Исходный снимок не сохранён")}</Badge>
              )}
            </div>
            <div className="capture-pair">
              <Button
                icon="camera"
                disabled={busy}
                onClick={() => void capture("original")}
              >
                {localized("Исходный снимок")}</Button>
              <Button
                icon="camera"
                disabled={busy}
                onClick={() => void capture("current")}
              >
                {localized("Текущий снимок")}</Button>
            </div>
            {client.can("design_reply_comment") && (
              <small className="muted">
                {localized("Новый ответ откроет обсуждение снова.")}</small>
            )}
          </div>
        )}
        {error && <Notice error>{error}</Notice>}
      </ThreadReplyComposer>
    </article>
  );
}
