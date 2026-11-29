import { localized } from "./localizedCopy.js";
import { useEffect, useMemo, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import type { DesignClient } from "./api.js";
import type { Camera, Comments as CommentData, OpenProject } from "./models.js";
import type { PreviewContext } from "./Preview.js";
import type { CanvasScene } from "./scene.js";
import type { FrameRender } from "./useCanvasRenders.js";
import { CommentComposer } from "./CommentComposer.js";
import { ThreadDetail } from "./ThreadDetail.js";
import { Button, Notice } from "./primitives.js";
import { commentAuthor } from "./commentPresentation.js";
import type { CommentDraft, useCommentSubmissions } from "./useCommentSubmissions.js";
import {
  commentAnchorGeometry,
  commentFallbackPinGeometry,
  commentThreadGeometry,
  positionCommentPopup,
  type BoxSize,
} from "./commentGeometry.js";
import "./comment-layer.css";

interface Props {
  client: DesignClient;
  project: OpenProject;
  renderRevision?: string;
  comments: CommentData | null;
  submissions: ReturnType<typeof useCommentSubmissions>;
  panelOpen: boolean;
  scene: CanvasScene;
  camera: Camera;
  records: Map<string, FrameRender>;
  contexts: Map<string, PreviewContext>;
  record: RenderRecord | null;
  initialBody?: string;
  draftObservation?: RenderRecord | null;
  target: Anchor | null;
  scope: ChangeScope;
  onScope: (scope: ChangeScope) => void;
  pending: boolean;
  scroll: { x: number; y: number };
  threadId: string;
  artboardName?: (id: string) => string | undefined;
  onThread: (thread: Thread | null) => void;
  onRefresh: (thread?: Thread | string) => Promise<boolean>;
  onClose: () => void;
  onEscape: () => void;
  showSavedComments: boolean;
  showComposer: boolean;
}

function useBoxSize() {
  const [element, ref] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState<BoxSize>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!element) return;
    const update = () => {
      const { width, height } = element.getBoundingClientRect();
      setSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, [element]);
  return { element, ref, size };
}

export function CommentLayer(input: Props) {
  const [recovered, setRecovered] = useState<CommentDraft | null>(null);
  const recovering = recovered && input.showComposer && !input.threadId && !input.target
    && recovered.record.workingCopyId === input.project.workingCopyId ? recovered : null;
  const props = recovering ? {
    ...input, target: recovering.target, initialBody: recovering.body, scroll: recovering.scroll,
    draftObservation: recovering.record, scope: recovering.scope, pending: false,
    onScope: (scope: ChangeScope) => setRecovered({ ...recovering, scope }),
    onClose: () => { setRecovered(null); input.onClose(); },
    onEscape: () => { setRecovered(null); input.onEscape(); },
  } : input;
  useEffect(() => {
    if (input.target || !input.showComposer || input.threadId) setRecovered(null);
  }, [input.target, input.showComposer, input.threadId]);
  const {
    client,
    project,
    comments,
    submissions,
    record,
    target,
    threadId,
    onThread,
    onClose,
    onEscape,
  } = props;
  const viewport = useBoxSize();
  const popup = useBoxSize();
  const visibleComments = props.showSavedComments ? comments : null;
  const active = visibleComments?.threads.find(({ thread }) => thread.id === threadId);
  const observation = props.draftObservation ?? record;
  const composing =
    client.can("design_create_comment") &&
    props.showComposer &&
    target &&
    observation &&
    !threadId;
  const framesById = useMemo(() => new Map(props.scene.frames.map(frame => [frame.artboard.id, frame])), [props.scene.frames]);
  const geometryInput = { ...props, framesById };
  const markers =
    visibleComments?.threads.map((item) => ({
      item,
      geometry:
        commentThreadGeometry(item, visibleComments, geometryInput) ??
        commentFallbackPinGeometry(item, geometryInput),
    })) ?? [];
  const activeRenderRevision = props.renderRevision ?? project.contentRevision;
  const activeMarker = markers.find(({ item }) => item.thread.id === threadId)?.geometry;
  const draft = composing ? commentAnchorGeometry(target, geometryInput, observation.renderId) : null;
  const draftKey = composing ? JSON.stringify([observation.renderId, target.kind, target.nodeId, target.instanceId, target.rect, target.hints?.relativePoint, props.scroll]) : null;
  const point = activeMarker?.point ?? draft?.point ?? null;
  const outline = activeMarker?.outline || draft?.outline;

  // Position popup in fixed viewport coordinates inside top-level document.body portal (z-index: 300),
  // auto-flipping left before hitting the viewport edge or any open right panel.
  const surfaceRect = viewport.element?.getBoundingClientRect() ?? {
    left: 0,
    top: 48,
    width: window.innerWidth,
    height: Math.max(0, window.innerHeight - 48),
  };
  const topClearance = 56;
  const rightPanelReserve =
    props.panelOpen && window.innerWidth > 780
      ? Math.min(340, Math.max(0, window.innerWidth - 24)) + 16
      : 0;
  const usableWidth = Math.max(280, window.innerWidth - rightPanelReserve);
  const usableHeight = Math.max(220, window.innerHeight - topClearance - 16);
  const screenPoint = point
    ? { x: surfaceRect.left + point.x, y: surfaceRect.top + point.y - topClearance }
    : null;
  const popupWidth = Math.min(352, Math.max(240, window.innerWidth - 32));
  const position = positionCommentPopup(
    screenPoint,
    { width: usableWidth, height: usableHeight },
    {
      width: popup.size.width || popupWidth,
      height: popup.size.height || (active ? 420 : 260),
    },
  );

  useLayoutEffect(() => {
    popup.element?.querySelector("textarea")?.focus({ preventScroll: true });
  }, [active?.thread.id, Boolean(composing), popup.element]);

  return (
    <div className="canvas-comment-layer" ref={viewport.ref}>
      {submissions.items.filter(item => item.draft.record.workingCopyId === project.workingCopyId).map(item => {
        if (item.error) return <div className="comment-save-error" key={item.id} role="alert">
          <p>{item.error}</p><p>{item.draft.body}</p>
          <Button disabled={Boolean(composing) || !props.showComposer} onClick={() => {
            setRecovered(item.draft);
            submissions.dismiss(item.id);
          }}>{localized("Вернуть в черновик")}</Button>
          <Button onClick={() => submissions.dismiss(item.id)}>{localized("Закрыть")}</Button>
        </div>;
        const pin = props.showSavedComments && commentAnchorGeometry(item.draft.target, geometryInput, item.draft.record.renderId);
        return pin && <span key={item.id} className="comment-pin pending" style={{ left: pin.point.x, top: pin.point.y }} role="status" aria-label={localized("Сохранение комментария")}>…</span>;
      })}
      {outline && (
        <div className="comment-area-outline" style={outline} />
      )}
      {markers.map(
        ({ item, geometry }) =>
          geometry && (
            <button
              key={item.thread.id}
              type="button"
              className={`comment-pin ${item.thread.status} ${threadId === item.thread.id ? "selected" : ""}`}
              style={{ left: geometry.point.x, top: geometry.point.y }}
              data-thread-id={item.thread.id}
              aria-label={localized("Открыть обсуждение")}
              aria-pressed={threadId === item.thread.id}
              onPointerDown={(event) => {
                if (event.button === 0) event.stopPropagation();
              }}
              onClick={() => onThread(item.thread)}
            >
              {commentAuthor(item.thread.messages[0]?.author ?? "human")[0]}
            </button>
          ),
      )}
      {(active || composing) &&
        createPortal(
          <section
            ref={popup.ref}
            className={active ? "canvas-thread-popup" : "canvas-comment-composer"}
            aria-label={active ? localized("Обсуждение комментария") : localized("Новый комментарий")}
            data-canvas-overlay=""
            data-comment-portal="true"
            data-thread-id={active?.thread.id}
            style={{
              left: position.x,
              top: position.y + topClearance,
              width: popupWidth,
              maxHeight: Math.max(200, window.innerHeight - topClearance - 24),
            }}
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                onEscape();
              }
            }}
          >
            <header className="canvas-comment-heading">
              <h2>{active ? localized("Обсуждение") : localized("Новый комментарий")}</h2>
              <Button
                variant="ghost"
                icon="close"
                aria-label={localized("Закрыть комментарий")}
                onClick={onClose}
              />
            </header>
            {active ? (
              <>
                {!point && active.anchorStatus.status === "exact" && (
                  <Notice>
                    {localized("Точное положение в текущем макете неизвестно. Исходную область можно посмотреть в снимке комментария.")}</Notice>
                )}
                <ThreadDetail
                  key={active.thread.id}
                  client={client}
                  project={project}
                  thread={active.thread}
                  anchorStatus={active.anchorStatus.status}
                  artboardName={props.artboardName}
                  onRefresh={props.onRefresh}
                  onDeleted={onClose}
                />
              </>
            ) : composing ? (
              <CommentComposer
                key={draftKey}
                client={client}
                project={project}
                renderRevision={activeRenderRevision}
                target={target}
                record={props.records.get(target.artboardId)?.record ?? null}
                initialBody={props.initialBody}
                observation={observation}
                scroll={props.scroll}
                scope={props.scope}
                onScope={props.onScope}
                pending={props.pending}
                initialCapture={recovering?.capture}
                onSending={(body, capture) => {
                  const submission = submissions.begin({ target, record: observation, body, capture, scope: props.scope, scroll: props.scroll });
                  onClose();
                  return submission;
                }}
                artboardName={props.artboardName}
                onCreated={submissions.created}
              />
            ) : null}
          </section>,
          document.body,
        )}
    </div>
  );
}
