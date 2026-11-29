import { publicSandbox } from "./publicSandbox.js";
import { localized } from "./localizedCopy.js";
import { useAgentDelivery } from "./agentDelivery.js";
import type { CommentSubmission } from "./useCommentSubmissions.js";
import { AgentDeliveryControl } from "./AgentDeliveryControl.js";
import { useRef, useState, type FormEvent } from "react";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import { DesignClient, errorMessage } from "./api.js";
import {
  threadSchema,
  shortRevision,
  type OpenProject,
} from "./models.js";
import { Button, Notice, Icon } from "./primitives.js";
import {
  AttachmentComposerStrip,
  useReviewAttachments,
} from "./ReviewAttachments.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { ScopeEditor } from "./ScopeEditor.js";
import { CommentTextarea } from "./CommentTextarea.js";
import { submitCommentOnEnter } from "./submitCommentOnEnter.js";

export function CommentComposer({
  scroll,
  pending,
  client,
  project,
  renderRevision,
  target,
  scope,
  onScope,
  record,
  observation,
  initialBody,
  artboardName,
  onSending,
  initialCapture = true,
  onCreated,
}: {
  scroll: { x: number; y: number };
  pending: boolean;
  client: DesignClient;
  project: OpenProject;
  renderRevision?: string;
  target: Anchor | null;
  scope: ChangeScope;
  onScope: (scope: ChangeScope) => void;
  record: RenderRecord | null;
  observation: RenderRecord;
  initialBody?: string;
  artboardName?: (id: string) => string | undefined;
  initialCapture?: boolean;
  onSending: (body: string, capture: boolean) => CommentSubmission;
  onCreated: (thread: Thread) => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [body, setBody] = useState(initialBody ?? "");
  const delivery = useAgentDelivery(client);
  const media = useReviewAttachments(client, project.workingCopyId);
  const sending = useRef(false);
  const [includeCapture, setIncludeCapture] = useState(!publicSandbox && initialCapture);
  const activeRenderRevision = renderRevision ?? project.contentRevision;
  const current =
    record?.contentRevision === activeRenderRevision &&
    record?.contentRevision === observation.contentRevision &&
    record?.renderId === observation.renderId &&
    record?.artboardId === observation.artboardId &&
    record?.artboardId === target?.artboardId &&
    record?.status === "ready";
  const hasContent = Boolean(body.trim() || media.attachments.length > 0);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!client.can("design_create_comment")) return;
    if (!target || !record || !current || sending.current || pending || media.uploading || !hasContent)
      return;
    sending.current = true;
    const attachmentIds = media.attachments.map((item) => item.attachmentId);
    const submission = onSending(body, includeCapture);
    let thread: Thread;
    try {
      thread = await client.operation(
        "design_create_comment",
        {
          workingCopyId: project.workingCopyId,
          target,
          changeScope: scope,
          body,
          ...(attachmentIds.length ? { attachmentIds } : {}),
          ...(includeCapture && target.rect ? { captureOriginal: true } : {}),
          observed: {
            contentRevision: record.contentRevision,
            renderId: record.renderId,
            theme: record.theme,
            viewport: record.viewport,
            scenario: record.scenario,
            scroll,
          },
        },
        threadSchema,
      );
    } catch (reason) {
      submission.failed(errorMessage(reason));
      return;
    } finally {
      sending.current = false;
    }
    submission.saved();
    onCreated(thread);
    await delivery.send(project.workingCopyId, thread);
  }

  return (
    <form
      className="comment-composer"
      data-review-composer
      onSubmit={(event) => void submit(event)}
      onPaste={media.onPaste}
      onDragOver={(event) => event.preventDefault()}
      onDrop={media.onDrop}
    >
      {target ? (
        <>
          <label className="comment-message-input">
            <span className="comment-sr-only">{localized("Текст комментария")}</span>
            <CommentTextarea
              autoFocus
              required={media.attachments.length === 0}
              maxLength={100000}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={submitCommentOnEnter}
              placeholder={localized("Добавить комментарий…")}
            />
          </label>
          <AttachmentComposerStrip
            client={client}
            workingCopyId={project.workingCopyId}
            attachments={media.attachments}
            onChange={media.setAttachments}
            onAddFiles={media.addFiles}
            uploading={media.uploading}
            uploadError={media.uploadError}
            disabled={!current}
          />
          {(pending || !current) && (
            <Notice>{localized("Цель комментария проверяется или устарела. Если макет обновился, скопируйте текст и выберите элемент заново.")}</Notice>
          )}
          <div className="comment-compose-actions">
            {!publicSandbox && <AgentDeliveryControl delivery={delivery} />}
            <Button
              type="submit"
              variant="primary"
              aria-label={localized("Добавить комментарий")}
              disabled={pending || media.uploading || !hasContent || !current}
            >
              <span className="comment-submit-label">{localized("Добавить комментарий")}</span>
              <span className="comment-submit-short" aria-hidden="true">{t("drawingAdd")}</span>
            </Button>
          </div>
          <details className="comment-advanced">
            <summary>{localized("Параметры комментария")}</summary>
            <div className="comment-advanced-content">
              <div className="comment-target">
                <Icon name={target.kind === "region" ? "region" : "pointer"} />
                <span>
                  <strong>{target.nodeId ?? localized("Область макета")}</strong>
                  <small>
                    {localized("Цель:") + " "}{artboardName?.(target.artboardId) ?? t("unknownBoard")}
                    {target.instanceId ? ` / ${target.instanceId}` : ""}
                  </small>
                </span>
              </div>
              <ScopeEditor
                scope={scope}
                onChange={onScope}
                artboardId={target.artboardId}
              />
              {!publicSandbox && <label className="comment-capture-option">
                <input
                  type="checkbox"
                  checked={includeCapture}
                  onChange={(event) => setIncludeCapture(event.target.checked)}
                />
                {localized("Сохранить снимок области")}</label>}
              <small className="muted">
                {localized("Сохранится показанная ревизия")}{" "}
                {record ? shortRevision(record.contentRevision) : "—"}
                {!publicSandbox && localized(". Снимок необязателен: при его недоступности комментарий сохранится.")}</small>
            </div>
          </details>
        </>
      ) : (
        <p className="muted">
          {localized("Нажмите на элемент в режиме комментариев или выделите область макета.")}</p>
      )}
    </form>
  );
}
