import { Button as UiButton } from "@helpra/ui/primitives";
import { useCanvasSurface } from './external/canvas-surface.js';
import { localized } from "./localizedCopy.js";
import { useCallback, useContext, useEffect, useMemo, useLayoutEffect, useRef, useState } from "react";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import type { DesignClient } from "./api.js";
import type { CameraStore } from "./cameraStore.js";
import { useCameraValue } from "./cameraStore.js";
import type { Comments as CommentData, OpenProject } from "./models.js";
import type { PreviewContext } from "./Preview.js";
import type { CanvasScene, SceneFrame } from "./scene.js";
import type { FrameRender } from "./useCanvasRenders.js";
import { useCommentDraftBinding } from "./useCommentDraftBinding.js";
import { CommentComposer } from "./CommentComposer.js";
import { commentComposerWidth } from "./CommentDraftForm.js";
import { DrawingCommentComposer, type DrawingCommentDraft } from "./drawing/DrawingCommentComposer.js";
import type { CommentPool, CommentPoolStatus } from "./useCommentPool.js";
import { ThreadDetail } from "./ThreadDetail.js";
import { Button, Notice } from "./primitives.js";
import { Toast } from "./Toaster.js";
import { commentAuthorInitial } from "./commentPresentation.js";
import { showCommentOverlay } from "./commentState.js";
import { CanvasPixelGridContext } from "./useCanvasPixelGrid.js";
import { projectArtboardOrigin, type CanvasPixelGrid } from "./camera.js";
import { DEFAULT_ARTBOARD_BORDER_RADIUS } from "../contracts/artboard-appearance.js";
import type { CommentDraft, useCommentSubmissions } from "./useCommentSubmissions.js";
import { useThreadReplyDrafts } from "./useThreadReplyDrafts.js";
import {
  commentAnchorGeometry,
  commentFallbackPinGeometry,
  draftAnchorGeometry,
  commentThreadGeometry,
  positionCommentPopup,
} from "./commentGeometry.js";
import { commentPopupMargin, commentPopupTop } from "./commentPopupDrag.js";
import { CommentPopup } from "./CommentPopup.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import "./comment-layer.css";

interface Props {
  client: DesignClient;
  project: OpenProject;
  comments: CommentData | null;
  submissions: ReturnType<typeof useCommentSubmissions>;
  drawing?: DrawingCommentDraft;
  panelOpen: boolean;
  scene: CanvasScene;
  cameraStore: CameraStore;
  records: Map<string, FrameRender>;
  contexts: Map<string, PreviewContext>;
  record: RenderRecord | null;
  initialBody?: string;
  draftId?: string;
  regionScreenshot?: boolean;
  rebindDraft?: boolean;
  draftObservation?: RenderRecord | null;
  target: Anchor | null;
  scope: ChangeScope;
  popupScope: string;
  onScope: (scope: ChangeScope) => void;
  pending: boolean;
  scroll: { x: number; y: number };
  threadId: string;
  hoveredThreadId: string | null;
  artboardName?: (id: string) => string | undefined;
  onThread: (thread: Thread | null) => void;
  onRefresh: (thread?: Thread | string) => Promise<boolean>;
  onClose: () => void;
  onRestoreDraft: () => void;
  onDraftSaved: () => void;
  showSavedComments: boolean;
  showComposer: boolean;
  pool?: CommentPool;
  poolStatus: CommentPoolStatus;
}

interface CommentLayerProps extends Props {
  visible: boolean;
  commentListComplete: boolean;
  deletedCommentIds: ReadonlySet<string>;
}

export function CommentLayer({ visible, commentListComplete, deletedCommentIds, ...props }: CommentLayerProps) {
  const replyDrafts = useThreadReplyDrafts(props.client, props.project.workingCopyId,
    commentListComplete ? props.comments : null, deletedCommentIds);
  return visible ? <VisibleCommentLayer {...props} replyDrafts={replyDrafts} /> : null;
}

function VisibleCommentLayer(input: Props & { replyDrafts: ReturnType<typeof useThreadReplyDrafts> }) {
  const { portal } = useCanvasSurface();
  const pixelGrid = useContext(CanvasPixelGridContext);
  const [recovered, setRecovered] = useState<(CommentDraft & { id: string }) | null>(null);
  const recovering = recovered && input.showComposer && !input.threadId && !input.target
    && recovered.record.workingCopyId === input.project.workingCopyId ? recovered : null;
  const props = recovering ? {
    ...input, target: recovering.target, initialBody: recovering.body, scroll: recovering.scroll,
    draftObservation: recovering.record, scope: recovering.scope, pending: false,
    onScope: (scope: ChangeScope) => setRecovered({ ...recovering, scope }),
    onClose: () => { setRecovered(null); input.onClose(); },
    onDraftSaved: () => setRecovered(current => current?.id === recovering.id ? null : current),
  } : input;
  useEffect(() => {
    if (input.target || !input.showComposer || input.threadId) setRecovered(null);
  }, [input.target, input.showComposer, input.threadId]);
  const {
    project,
    comments,
    submissions,
    record,
    target,
    threadId,
    onThread,
  } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const active = comments?.threads.find(({ thread }) => thread.id === threadId);
  const observation = props.draftObservation ?? record;
  const composing = Boolean(
    props.client.can("design_create_comment") &&
    props.showComposer &&
    target &&
    observation &&
    !threadId,
  );
  const framesById = useMemo(() => new Map(props.scene.frames.map(frame => [frame.artboard.id, frame])), [props.scene.frames]);
  const liveCamera = input.cameraStore.get();
  const geometryInput = useMemo(
    () => ({ project: props.project, scene: props.scene, records: props.records, contexts: props.contexts, framesById, pixelGrid }),
    [props.project, props.scene, props.records, props.contexts, framesById, pixelGrid],
  );
  const visibleThreads = useMemo(
    () => comments?.threads.filter(({ thread }) => showCommentOverlay(thread, props.showSavedComments, threadId, props.hoveredThreadId)) ?? [],
    [comments, props.showSavedComments, threadId, props.hoveredThreadId],
  );
  const markers = useMemo(() => {
    if (!comments) return [];
    const camera = input.cameraStore.get();
    const inputWithCamera = { ...geometryInput, camera };
    return visibleThreads.map((item) => ({
      item,
      geometry:
        commentThreadGeometry(item, comments, inputWithCamera) ??
        commentFallbackPinGeometry(item, inputWithCamera),
    }));
  }, [visibleThreads, comments, geometryInput, input.cameraStore]);
  const projectSubmissions = useMemo(
    () => submissions.items.filter(item => item.draft.record.workingCopyId === project.workingCopyId),
    [submissions.items, project.workingCopyId],
  );
  const pinElsRef = useRef(new Map<string, HTMLElement>());
  const pendingPinElsRef = useRef(new Map<string, HTMLElement>());
  const registerPinEl = useCallback((id: string, el: HTMLElement | null) => {
    if (el) pinElsRef.current.set(id, el);
    else pinElsRef.current.delete(id);
  }, []);
  const registerPendingPinEl = useCallback((id: string, el: HTMLElement | null) => {
    if (el) pendingPinElsRef.current.set(id, el);
    else pendingPinElsRef.current.delete(id);
  }, []);

  // Update pin coordinates directly on DOM nodes when the camera pans/zooms without re-rendering React.
  useLayoutEffect(() => {
    if (!visibleThreads.length && !projectSubmissions.length) return;
    const syncPins = () => {
      const camera = input.cameraStore.get();
      const inputWithCamera = { ...geometryInput, camera };
      if (comments) {
        for (const item of visibleThreads) {
          const el = pinElsRef.current.get(item.thread.id);
          if (!el) continue;
          const geom = commentThreadGeometry(item, comments, inputWithCamera) ?? commentFallbackPinGeometry(item, inputWithCamera);
          if (geom) {
            el.style.left = `${geom.point.x}px`;
            el.style.top = `${geom.point.y}px`;
          }
        }
      }
      if (props.showSavedComments && pendingPinElsRef.current.size) {
        for (const item of projectSubmissions) {
          if (item.error) continue;
          const el = pendingPinElsRef.current.get(item.id);
          if (!el) continue;
          const pin = commentAnchorGeometry(item.draft.target, inputWithCamera, item.draft.record.renderId);
          if (pin) {
            el.style.left = `${pin.point.x}px`;
            el.style.top = `${pin.point.y}px`;
          }
        }
      }
    };
    syncPins();
    return input.cameraStore.subscribe(syncPins);
  }, [input.cameraStore, visibleThreads, comments, geometryInput, projectSubmissions, props.showSavedComments]);

  return (
    <div className="canvas-comment-layer" ref={viewport}>
      {projectSubmissions.map(item => {
        if (item.error) return <Toast elevation="lift" className="comment-save-error" key={item.id} tone="error">
          <div className="toast-message"><p>{item.error}</p><p>{item.draft.body}</p></div>
          <div className="toast-actions">
            <Button disabled={composing || !props.showComposer} onClick={() => {
              props.onRestoreDraft();
              setRecovered({ ...item.draft, id: item.id });
              submissions.dismiss(item.id);
            }}>{localized("Вернуть в черновик")}</Button>
            <Button onClick={() => submissions.dismiss(item.id)}>{localized("Закрыть")}</Button>
          </div>
        </Toast>;
        const pin = props.showSavedComments && commentAnchorGeometry(item.draft.target, { ...geometryInput, camera: liveCamera }, item.draft.record.renderId);
        return pin && <span key={item.id} ref={el => registerPendingPinEl(item.id, el)} className="comment-pin pending" style={{ left: pin.point.x, top: pin.point.y }} role="status" aria-label={localized("Сохранение комментария")}>…</span>;
      })}
      {markers.map(
        ({ item, geometry }) =>
          geometry && (
            <UiButton variant="ghost" size="sm"
              key={item.thread.id}
              ref={el => registerPinEl(item.thread.id, el)}
              type="button"
              className={`comment-pin ${item.thread.status} ${threadId === item.thread.id ? "selected" : ""}`}
              style={{ left: geometry.point.x, top: geometry.point.y }}
              data-thread-id={item.thread.id}
              data-comment-pool-menu={props.pool?.canToggle(item.thread) || props.pool?.hasThread(item.thread.id) ? "" : undefined}
              aria-label={localized("Открыть обсуждение")}
              aria-pressed={threadId === item.thread.id}
              onPointerDown={(event) => {
                if (event.button === 0) event.stopPropagation();
              }}
              onClick={() => onThread(item.thread)}
            >
              {commentAuthorInitial(item.thread.messages[0])}
            </UiButton>
          ),
      )}
      {(active || composing || props.drawing) && (
        <ActiveCommentOverlay
          props={props}
          active={active}
          composing={composing}
          recovering={recovering}
          framesById={framesById}
          pixelGrid={pixelGrid}
          viewportElement={viewport.current}
          portal={portal}
        />
      )}
    </div>
  );
}

function ActiveCommentOverlay({
  props,
  active,
  composing,
  recovering,
  framesById,
  pixelGrid,
  viewportElement,
  portal,
}: {
  props: Props & { replyDrafts: ReturnType<typeof useThreadReplyDrafts> };
  active: NonNullable<CommentData["threads"][number]> | undefined;
  composing: boolean;
  recovering: CommentDraft | null;
  framesById: ReadonlyMap<string, SceneFrame>;
  pixelGrid: CanvasPixelGrid | undefined;
  viewportElement: HTMLElement | null;
  portal: HTMLElement | null;
}) {
  const camera = useCameraValue(props.cameraStore);
  const { t } = useWorkbenchLanguage();
  const { client, project, comments, submissions, record, target, onClose, drawing } = props;
  const observation = props.draftObservation ?? record;
  const frame = target ? props.records.get(target.artboardId) : undefined;
  const current = frame?.status === "ready" ? frame.record : undefined;
  const submissionRecord = client.identity?.mode === "server" && frame?.status === "ready" ? frame.verifiedRecord : undefined;
  const rebind = recovering ? recovering.saveAttempt?.outcome === "rejected" : props.rebindDraft;
  const rebound = useCommentDraftBinding(target, observation, current, current && props.contexts.get(current.renderId),
    Boolean(composing && rebind));
  const boundTarget = rebound?.target ?? target;
  const boundObservation = rebound?.record ?? observation;
  const boundScroll = rebound?.scroll ?? props.scroll;
  const geometryInput = { ...props, camera, framesById, pixelGrid };
  const activeMarker = active && comments
    ? (commentThreadGeometry(active, comments, geometryInput) ?? commentFallbackPinGeometry(active, geometryInput))
    : undefined;
  const anchorStatus = active && !active.anchorPending && comments?.workingCopyId === project.workingCopyId &&
    comments.contentRevision === project.contentRevision ? active.anchorStatus.status : undefined;
  const draft = composing && boundTarget && boundObservation ? draftAnchorGeometry(boundTarget, geometryInput, boundObservation, boundScroll) : null;
  const draftKey = composing && observation && target ? props.draftId ?? JSON.stringify([observation.renderId, target.kind, target.nodeId, target.instanceId, target.rect, target.hints?.relativePoint, props.scroll]) : null;
  const draftSession = draftKey && JSON.stringify([props.popupScope, "draft", draftKey]);
  const drawingSession = JSON.stringify([props.popupScope, "drawing"]);
  const drawingOpen = !active && Boolean(drawing?.open);
  const created = active && submissions.createdPopup?.threadId === active.thread.id ? submissions.createdPopup : undefined;
  const popupKey = created?.key ?? (active ? JSON.stringify([project.workingCopyId, "thread", active.thread.id])
    : drawingOpen ? drawingSession : draftSession);
  const point = activeMarker?.point ?? draft?.point ?? null;
  const outline = activeMarker?.outline || draft?.outline;
  const outlineArtboardId = activeMarker?.outline ? active?.anchorStatus.anchor.artboardId : boundTarget?.artboardId;
  const outlineFrame = outlineArtboardId ? framesById.get(outlineArtboardId) : undefined;
  const outlineOrigin = outlineFrame && projectArtboardOrigin(camera, outlineFrame.position, pixelGrid);

  // Position popup in fixed viewport coordinates inside top-level document.body portal (z-index: 300),
  // auto-flipping left before hitting the viewport edge or any open right panel.
  // Only measure the live DOM origin when a popup card is open so pan/zoom stays layout-free.
  const surfaceRect = point
    ? (viewportElement?.getBoundingClientRect() ?? {
        left: 0,
        top: 48,
        width: window.innerWidth,
        height: Math.max(0, window.innerHeight - 48),
      })
    : null;
  const topClearance = commentPopupTop - commentPopupMargin;
  const rightPanelReserve =
    props.panelOpen && window.innerWidth > 780
      ? Math.min(340, Math.max(0, window.innerWidth - 24)) + 16
      : 0;
  const usableWidth = Math.max(280, window.innerWidth - rightPanelReserve);
  const usableHeight = Math.max(220, window.innerHeight - topClearance - 16);
  const screenPoint = point && surfaceRect
    ? { x: surfaceRect.left + point.x, y: surfaceRect.top + point.y - topClearance }
    : null;
  const popupWidth = Math.min(commentComposerWidth, Math.max(0, window.innerWidth - 2 * commentPopupMargin));
  return (
    <>
      {outline && outlineFrame && outlineOrigin && (
        <div className="comment-outline-clip" style={{
          left: outlineOrigin.x, top: outlineOrigin.y,
          width: outlineFrame.artboard.viewport.width * camera.zoom,
          height: outlineFrame.artboard.viewport.height * camera.zoom,
          borderRadius: (outlineFrame.artboard.borderRadius ?? DEFAULT_ARTBOARD_BORDER_RADIUS) * camera.zoom,
        }}>
          <div className="comment-area-outline" style={{
            ...outline, left: outline.left - outlineOrigin.x, top: outline.top - outlineOrigin.y,
          }} />
        </div>
      )}
      <CommentPopup sessionKey={popupKey} kind={active ? "thread" : drawingOpen ? "drawing" : "draft"}
        title={active ? localized("Обсуждение комментария") : drawingOpen ? t("drawingCommentTitle") : localized("Новый комментарий")}
        width={popupWidth} portal={portal} threadId={active?.thread.id} createdFromDraft={Boolean(created)}
        poolMenu={active && (props.pool?.canToggle(active.thread) || props.pool?.hasThread(active.thread.id))}
        position={size => {
          const position = positionCommentPopup(screenPoint, { width: usableWidth, height: usableHeight }, {
            width: size.width || popupWidth,
            height: size.height || (active ? 420 : 184),
          });
          return { x: position.x, y: position.y + topClearance };
        }}>
        {retainPosition => <>
          {drawing && <DrawingCommentComposer
            drawing={drawing} camera={camera} scene={props.scene} client={client} project={project} pool={props.pool}
            pinLayer={viewportElement} onSaving={(mode, items) => {
              retainPosition();
              return submissions.beginSave(drawingSession, mode, () => drawing.onSaved(items), () => drawing.canOpenSaved(items));
            }} />}
          {active ? (
            <>
              {!point && anchorStatus === "exact" && (
                <Notice>
                  {localized("Точное положение в текущем макете неизвестно. Исходную область можно посмотреть в снимке комментария.")}</Notice>
              )}
              <ThreadDetail
                key={active.thread.id}
                client={client}
                project={project}
                thread={active.thread}
                reply={props.replyDrafts.forThread(active.thread.id)}
                pool={props.pool}
                poolStatus={props.poolStatus}
                anchorStatus={anchorStatus}
                creationMode={created?.mode}
                artboardName={props.artboardName}
                onRefresh={props.onRefresh}
                onDeleted={onClose}
                onClose={onClose}
              />
            </>
          ) : draftSession && boundTarget && observation ? (
            <CommentComposer
              key={draftKey}
              client={client}
              project={project}
              pool={props.pool}
              target={boundTarget}
              record={current ?? null}
              submissionRecord={submissionRecord}
              initialBody={props.initialBody}
              observation={rebound?.record ?? observation}
              scroll={boundScroll}
              scope={props.scope}
              onScope={props.onScope}
              rebindDraft={rebind}
              pending={props.pending}
              initialCapture={recovering?.capture}
              initialMode={recovering?.deliveryMode}
              initialAttachments={recovering?.attachments}
              initialInlineRegion={recovering?.inlineRegion}
              initialSaveAttempt={recovering?.saveAttempt}
              regionScreenshot={props.regionScreenshot}
              capturePreview={boundObservation ? props.contexts.get(boundObservation.renderId)?.capture : undefined}
              onSending={(body, capture, deliveryMode, attachments, saveAttempt, inlineRegion) => {
                retainPosition();
                return submissions.begin({
                  target: boundTarget, record: submissionRecord ?? boundObservation ?? observation, body, capture, deliveryMode,
                  scope: props.scope, scroll: boundScroll, attachments, inlineRegion, saveAttempt,
                }, draftSession, props.onDraftSaved);
              }}
              artboardName={props.artboardName}
              onClose={onClose}
            />
          ) : null}
        </>}
      </CommentPopup>
    </>
  );
}
