import { Checkbox, Button as UiButton } from '@helpra/ui/primitives';
import { publicSandbox } from "./publicSandbox.js";
import { localized } from "./localizedCopy.js";
import { useContext, useState } from "react";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import type { ReviewImage } from "../contracts/review-image.js";
import type { CaptureLivePreview } from "../render/bridge-client.js";
import { errorMessage, type DesignClient } from "./api.js";
import {
  shortRevision,
  type OpenProject,
} from "./models.js";
import { Button, Notice, Icon } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { ScopeEditor } from "./ScopeEditor.js";
import type { CommentDeliveryMode } from "./CommentDeliveryActions.js";
import { CommentDraftForm, useCommentDraft, type CommentDraftInput } from "./CommentDraftForm.js";
import type { CommentPool } from "./useCommentPool.js";
import type { CommentDraft, useCommentSubmissions } from "./useCommentSubmissions.js";
import { useAutomaticCommentAttachment } from "./useAutomaticCommentAttachment.js";
import { makeRegionAttachment } from "./commentCapture.js";
import { ExternalUserNameContext } from "./external/user-name.js";
import { useCommentCreation, type CommentSaveAttempt } from "./useCommentCreation.js";
import { useCommentGeometry } from "./useCommentGeometry.js";

export function CommentComposer({
  scroll,
  pending,
  client,
  project,
  pool,
  target,
  scope,
  onScope,
  record,
  submissionRecord = record,
  observation,
  initialBody,
  rebindDraft,
  artboardName,
  onSending,
  initialCapture = true,
  initialMode,
  initialAttachments,
  initialInlineRegion,
  initialSaveAttempt,
  regionScreenshot,
  capturePreview,
  onClose,
}: {
  scroll: { x: number; y: number };
  pending: boolean;
  client: DesignClient;
  project: OpenProject;
  pool?: CommentPool;
  target: Anchor | null;
  scope: ChangeScope;
  onScope: (scope: ChangeScope) => void;
  record: RenderRecord | null;
  submissionRecord?: RenderRecord | null;
  observation: RenderRecord;
  initialBody?: string;
  rebindDraft?: boolean;
  artboardName?: (id: string) => string | undefined;
  initialCapture?: boolean;
  initialMode?: CommentDeliveryMode;
  initialAttachments?: ReviewImage[];
  initialInlineRegion?: CommentDraft["inlineRegion"];
  initialSaveAttempt?: CommentSaveAttempt;
  regionScreenshot?: boolean;
  capturePreview?: CaptureLivePreview;
  onSending: (body: string, capture: boolean, mode: CommentDeliveryMode, attachments: ReviewImage[], attempt: CommentSaveAttempt,
    inlineRegion?: CommentDraft["inlineRegion"]) => ReturnType<ReturnType<typeof useCommentSubmissions>["begin"]>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const creation = useCommentCreation(client, initialSaveAttempt);
  const externalUserName = useContext(ExternalUserNameContext)?.trim();
  const [regionRemoved, setRegionRemoved] = useState(false);
  const [includeCapture, setIncludeCapture] = useState(!publicSandbox && initialCapture);
  // Mount these controls when opened and keep their form validation after closing.
  const [settings, setSettings] = useState<"unopened" | "open" | "closed">("unopened");
  const settingsOpen = settings === "open";
  const current =
    record?.status === "ready" &&
    record.workingCopyId === project.workingCopyId &&
    record.projectId === project.projectId &&
    record.contentRevision === observation.contentRevision &&
    record.renderId === observation.renderId &&
    record.artboardId === observation.artboardId &&
    record.artboardId === target?.artboardId &&
    (client.identity?.mode !== "server" || submissionRecord?.contentRevision === project.contentRevision);
  const previousRegion = initialSaveAttempt?.autoAttachmentId ?? initialInlineRegion?.id;
  const autoRegion = (regionScreenshot || Boolean(previousRegion)) && !regionRemoved && (capturePreview || client.can("design_screenshot_region"));
  const geometry = useCommentGeometry(client, !publicSandbox && current && !pending && !creation.retry ? submissionRecord ?? undefined : undefined,
    target, scroll, includeCapture);
  const regionRect = autoRegion && current && !pending ? target.rect : undefined;
  const regionKey = regionRect ? JSON.stringify([record?.renderId, regionRect, scroll, creation.captureGeneration]) : null;
  const region = useAutomaticCommentAttachment(client, project.workingCopyId, regionKey, async signal => {
    if (!record || !regionRect) throw new Error(t("regionImageFailed"));
    return { file: await makeRegionAttachment(client, record, regionRect, scroll, capturePreview, signal), metadata: undefined };
  }, t("regionImageFailed"));
  const discardRegion = () => setRegionRemoved(true);
  const draft = useCommentDraft(client, project.workingCopyId, { pool, initialBody, initialMode,
    initialAttachments: autoRegion ? initialAttachments?.filter(image => image.attachmentId !== previousRegion) : initialAttachments,
    retryAttachments: creation.retry?.attachments,
    refreshStaged: initialSaveAttempt?.outcome === "rejected",
    autoAttachment: autoRegion ? { image: region.image, pending: region.pending ? t("regionImagePending") : undefined, onRemove: discardRegion } : undefined,
  });

  async function create({ body, attachmentIds, attachments, mode }: CommentDraftInput) {
    const inlineRegion = region.inline && region.image ? { id: region.image.id, image: region.inline } : initialInlineRegion;
    const inline = inlineRegion && attachmentIds.includes(inlineRegion.id) ? inlineRegion : undefined;
    const savedIds = inline ? attachmentIds.filter(id => id !== inline.id) : attachmentIds;
    const prepared = creation.prepare(target && submissionRecord ? {
      workingCopyId: project.workingCopyId,
      target,
      changeScope: scope,
      body,
      ...(savedIds.length ? { attachmentIds: savedIds } : {}),
      ...(inline ? { inlineAttachments: [inline.image] } : {}),
      ...(includeCapture && target.rect ? { captureOriginal: true } : {}),
      ...(target.kind === "node" && target.rect && target.hints?.relativePoint ? { liveNodeGeometry: true } : {}),
      observed: {
        contentRevision: submissionRecord.contentRevision,
        renderId: submissionRecord.renderId,
        theme: submissionRecord.theme,
        viewport: submissionRecord.viewport,
        scenario: submissionRecord.scenario,
        scroll,
      },
    } : undefined, attachments, region.image?.attachmentId);
    if (!prepared) return;
    const { attempt, save } = prepared;
    const submission = onSending(body, includeCapture, mode, attachments, attempt, inline);
    let thread: Thread;
    try {
      thread = await save();
    } catch (reason) {
      submission.failed(errorMessage(reason));
      throw reason;
    }
    return { thread, acknowledge: () => submission.saved(thread) };
  }

  return (
    <>
      <header className="canvas-comment-heading" data-comment-drag-handle="">
        <h2>
          <UiButton variant="ghost" size="sm" type="button" className="comment-settings-trigger" aria-expanded={settingsOpen}
            aria-description={localized("Параметры комментария")} data-tooltip={localized("Параметры комментария")}
            onClick={() => setSettings(settingsOpen ? "closed" : "open")}>{localized("Новый комментарий")}</UiButton>
        </h2>
        <strong className="comment-author truncate" data-private={externalUserName ? "" : undefined}>
          {externalUserName || localized("Вы")}
        </strong>
        <Button variant="ghost" icon="close" aria-label={localized("Закрыть комментарий")} onClick={onClose} />
      </header>
      {target ? (
        <CommentDraftForm
          draft={draft}
          label={localized("Текст комментария")}
          placeholder={localized("Добавить комментарий…")}
          blocked={!creation.retry && (pending || !current || geometry.pending || geometry.failed)}
          create={create}
          notice={creation.retry ? undefined : geometry.failed ? (
            <Notice error>{t("commentGeometryFailed")}
              <Button variant="ghost" onClick={geometry.retry}>{t("commentGeometryRetry")}</Button>
            </Notice>
          ) : geometry.pending ? <Notice>{t("commentGeometryPending")}</Notice> : autoRegion && region.error ? (
            <Notice error>{t("regionImageFailed")}
              <Button variant="ghost" onClick={region.retry}>{t("drawingImageRetry")}</Button>
              <Button variant="ghost" onClick={discardRegion}>{t("regionImageDiscard")}</Button>
            </Notice>
          ) : !current && !rebindDraft && (
            <Notice>{localized("Цель комментария проверяется или устарела. Если макет обновился, скопируйте текст и выберите элемент заново.")}</Notice>
          )}
        >
          {settings !== "unopened" && <div className="comment-advanced-content" hidden={!settingsOpen} onInvalid={() => setSettings("open")}>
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
              <Checkbox

                checked={includeCapture}
                onChange={(event) => setIncludeCapture(event.target.checked)}
              />
              {localized("Сохранить снимок области")}</label>}
            <small className="muted">
              {localized("Сохранится показанная ревизия")}{" "}
              {record ? shortRevision(record.contentRevision) : "—"}
              {!publicSandbox && localized(". Снимок необязателен: при его недоступности комментарий сохранится.")}</small>
          </div>}
        </CommentDraftForm>
      ) : (
        <div className="comment-composer">
          <p className="muted">
            {localized("Нажмите на элемент в режиме комментариев или выделите область макета.")}</p>
        </div>
      )}
    </>
  );
}
