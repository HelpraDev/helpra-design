import { publicSandbox } from "./publicSandbox.js";
import { localized } from "./localizedCopy.js";
import { useAgentDelivery } from "./agentDelivery.js";
import { AgentDeliveryControl } from "./AgentDeliveryControl.js";
import { CommentDeliveryStatus, useCommentDeliveryStatuses } from "./CommentDeliveryStatus.js";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { Thread } from "../contracts/review.js";
import { DesignClient, errorMessage } from "./api.js";
import {
  captureSchema,
  jsonSchema,
  threadSchema,
  shortRevision,
  type OpenProject,
} from "./models.js";
import { Badge, Button, Notice } from "./primitives.js";
import {
  AttachmentComposerStrip,
  ReviewAttachmentGallery,
  useReviewAttachments,
} from "./ReviewAttachments.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { CommentEvidence } from "./CommentEvidence.js";
import { ScopeSummary } from "./ScopeEditor.js";
import { statusLabel } from "./commentLabels.js";
import { DrawingSnapshot } from "./drawing/DrawingSnapshot.js";
import { submitCommentOnEnter } from "./submitCommentOnEnter.js";
import {
  commentAuthor,
  commentTime,
  replyCount,
} from "./commentPresentation.js";

export function ThreadDetail({
  client,
  project,
  thread,
  anchorStatus,
  artboardName,
  onRefresh,
  onDeleted,
}: {
  client: DesignClient;
  project: OpenProject;
  thread: Thread;
  anchorStatus: string;
  artboardName?: (id: string) => string | undefined;
  onRefresh: (thread?: Thread | string) => Promise<boolean>;
  onDeleted?: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const board = artboardName?.(thread.target.artboardId) ?? t("unknownBoard");
  const delivery = useAgentDelivery(client, client.can("design_reply_comment"));
  const statuses = useCommentDeliveryStatuses(client, project.workingCopyId, thread.id);
  const [reply, setReply] = useState("");
  const replyMedia = useReviewAttachments(client, project.workingCopyId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const scope = useMemo(() => ({ active: true }), [project.workingCopyId, project.contentRevision, thread.id]);
  useEffect(() => {
    scope.active = true;
    setBusy(false);
    setError("");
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

  async function send(event: FormEvent) {
    event.preventDefault();
    if (
      busy ||
      replyMedia.uploading ||
      (!reply.trim() && replyMedia.attachments.length === 0) ||
      !client.can("design_reply_comment")
    ) {
      return;
    }
    setBusy(true);
    setError("");
    const attachmentIds = replyMedia.attachments.map((item) => item.attachmentId);
    try {
      const updated = await client.operation(
        "design_reply_comment",
        {
          workingCopyId: project.workingCopyId,
          threadId: thread.id,
          expectedThreadVersion: thread.threadVersion,
          body: reply,
          ...(attachmentIds.length ? { attachmentIds } : {}),
        },
        threadSchema,
      );
      if (!scope.active) return;
      setReply((value) => value === reply ? "" : value);
      replyMedia.reset();
      void delivery.send(project.workingCopyId, updated).then(statuses.reload);
      if (!await onRefresh(updated) && scope.active) setError(localized("Изменение сохранено, но список обсуждений не обновлён. Обновите обсуждения перед продолжением."));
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
      if (!scope.active) return;
      onDeleted?.();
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
  const drawingLayer = thread.drawingGeometry?.layers.find(layer => layer.artboardId === thread.target.artboardId);
  return (
    <article className="thread-detail" data-thread-id={thread.id}>
      <div className="thread-detail-heading">
        <span className="eyebrow">
          {replyCount(thread.messages.length - 1)}
        </span>
        <Badge
          tone={
            thread.status === "resolved"
              ? "success"
              : thread.status === "addressed"
                ? "accent"
                : "neutral"
          }
        >
          {statusLabel[thread.status]}
        </Badge>
      </div>
      {anchorStatus !== "exact" && (
        <Notice>
          {anchorStatus === "missing"
            ? localized("Цель удалена или недоступна. Обсуждение сохранено.")
            : localized("Привязка требует проверки. Цель не будет заменена автоматически.")}
        </Notice>
      )}
      <ol className="thread-messages">
        {thread.messages.map((message) => {
          const dispatch = statuses.items.find(item => item.messageId === message.id)?.dispatch;
          return (
          <li key={message.id} className={`message ${message.author}`}>
            <div className="message-heading">
              <span
                className={`comment-avatar ${message.author}`}
                aria-hidden="true"
              >
                {commentAuthor(message.author)[0]}
              </span>
              <strong>{commentAuthor(message.author)}</strong>
              <time dateTime={message.createdAt}>
                {commentTime(message.createdAt)}
              </time>
            </div>
            {message.body && <p>{message.body}</p>}
            <ReviewAttachmentGallery attachments={message.attachments} />
            {!publicSandbox && <CommentDeliveryStatus client={client} workingCopyId={project.workingCopyId}
              threadId={thread.id} messageId={message.id} dispatch={dispatch} onRetry={statuses.reload} />}
          </li>
          );
        })}
      </ol>
      {"kind" in observation && drawingLayer && <DrawingSnapshot observation={observation} layer={drawingLayer} />}
      {client.can("design_reply_comment") && (
        <form
          data-review-composer
          onSubmit={(event) => void send(event)}
          onPaste={replyMedia.onPaste}
          onDragOver={(event) => event.preventDefault()}
          onDrop={replyMedia.onDrop}
        >
          <label className="comment-message-input">
            <span className="comment-sr-only">{localized("Ответ в обсуждении")}</span>
            <textarea
              rows={2}
              value={reply}
              maxLength={100000}
              onChange={(event) => setReply(event.target.value)}
              onKeyDown={submitCommentOnEnter}
              placeholder={localized("Ответить…")}
              required={replyMedia.attachments.length === 0}
            />
          </label>
          <AttachmentComposerStrip
            client={client}
            workingCopyId={project.workingCopyId}
            attachments={replyMedia.attachments}
            onChange={replyMedia.setAttachments}
            onAddFiles={replyMedia.addFiles}
            uploading={replyMedia.uploading}
            uploadError={replyMedia.uploadError}
            disabled={busy}
            compact
          />
          <div className="comment-compose-actions">
            {!publicSandbox && <AgentDeliveryControl delivery={delivery} />}
            <Button
              type="submit"
              variant="primary"
              disabled={busy || replyMedia.uploading || (!reply.trim() && replyMedia.attachments.length === 0)}
            >
              {localized("Отправить ответ")}
            </Button>
          </div>
        </form>
      )}
      {(client.can("design_set_comment_status") || client.can("design_delete_comment")) && (
        <div className="thread-status-actions">
          {client.can("design_set_comment_status") && (
            thread.status !== "resolved" ? (
              <Button
                variant="ghost"
                icon="check"
                disabled={busy}
                onClick={() => void change("resolved")}
              >
                {thread.status === "addressed"
                  ? localized("Принять исправление")
                  : localized("Закрыть обсуждение")}
              </Button>
            ) : (
              <Button
                variant="ghost"
                icon="refresh"
                disabled={busy}
                onClick={() => void change("open")}
              >
                {localized("Открыть снова")}</Button>
            )
          )}
          {client.can("design_set_comment_status") && thread.status === "addressed" && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => void change("open")}
            >
              {localized("Вернуть в работу")}</Button>
          )}
          {client.can("design_delete_comment") && (
            <Button
              variant="ghost"
              icon="trash"
              aria-label={localized("Удалить обсуждение")}
              data-tooltip={localized("Удалить обсуждение")}
              className="thread-delete-btn"
              disabled={busy}
              onClick={() => void deleteThread()}
            />
          )}
        </div>
      )}
      <details className="comment-advanced">
        <summary>{localized("Контекст и проверка")}</summary>
        <div className="comment-advanced-content">
          <small className="mono">
            <a href={discussionUrl.href} data-tooltip={localized("Ссылка на обсуждение")}>{thread.messages[0]?.body ?? t("unknownThread")}</a> · v{thread.threadVersion}
          </small>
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
      </details>
      {error && <Notice error>{error}</Notice>}
    </article>
  );
}
