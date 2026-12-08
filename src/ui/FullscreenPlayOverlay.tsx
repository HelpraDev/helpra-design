import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Badge, Toast, trapModalFocus, type BadgeTone } from "@helpra/ui/primitives";
import type { ArtboardApprovalStatus } from "../contracts/artboard-approval.js";
import type { Rect } from "../contracts/common.js";
import type { Artboard } from "../contracts/project.js";
import type { PreviewNavigateArtboard, RenderRecord } from "../contracts/render.js";
import type { FrameRender } from "./useCanvasRenders.js";
import { Preview } from "./Preview.js";
import { Button, Icon, IconButton } from "./primitives.js";
import { restoreFocusWithoutCanvasPan } from "./canvasFit.js";
import { fullscreenPlayLayout } from "./fullscreenPlayLayout.js";
import { popFullscreenPlayHistory, pushFullscreenPlayHistory, startFullscreenPlayDeadline, type FullscreenPlayHistory } from "./fullscreenPlayState.js";
import { observeSurfacePixelGrid } from "./previewPixelGrid.js";
import { buildPreviewTransitionRules } from "./transitions/transitionUtils.js";
import type { useScreenTransitions } from "./transitions/useScreenTransitions.js";
import { localized } from "./localizedCopy.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { approvalStatusLabel } from "./approvals/approvalUtils.js";
import { useWorkflowText } from "./workflow/workflowCopy.js";
import { workflowStatusName, type ApprovalRowItem } from "./workflow/workflowPresentation.js";
import { isTypingTarget } from "./keyboardTarget.js";
import { DEFAULT_ARTBOARD_BORDER_RADIUS } from "../contracts/artboard-appearance.js";

const statusTone: Record<ArtboardApprovalStatus, BadgeTone> = {
  approved: "success",
  pending_approval: "warning",
  needs_rework: "danger",
  in_progress: "neutral",
};

interface Props {
  artboard: Artboard;
  approval: ReadonlyMap<string, ApprovalRowItem>;
  artboards: readonly { value: Artboard }[];
  render?: FrameRender;
  transitions?: ReturnType<typeof useScreenTransitions>;
  onNavigateArtboard: (targetArtboardId: string) => void;
  onGrantExpired?: (record: RenderRecord) => void;
  onClose: () => void;
}

interface PlayFrame {
  key: string;
  artboard: Artboard;
  record?: RenderRecord;
}

export function FullscreenPlayOverlay({
  artboard, approval, artboards, render, transitions, onNavigateArtboard, onGrantExpired, onClose,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const workflowText = useWorkflowText();
  const dialogId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const backToCanvasRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [stage, setStage] = useState<{ bounds: Rect; dpr: number }>();
  const [presented, setPresented] = useState<PlayFrame>();
  const [history, setHistory] = useState<FullscreenPlayHistory>({ back: [], forward: [] });
  const [diagnostic, setDiagnostic] = useState("");
  const [timedOutArtboard, setTimedOutArtboard] = useState<string>();
  const record = render?.record?.artboardId === artboard.id ? render.record : undefined;
  const requested: PlayFrame | undefined = timedOutArtboard === artboard.id
    ? { key: `timeout:${artboard.id}`, artboard }
    : record?.previewUrl
    ? { key: `${record.channelId}/${record.renderId}`, artboard, record }
    : render?.status === "error" ? { key: `error:${artboard.id}`, artboard } : undefined;
  const staging = requested && requested.key !== presented?.key ? requested : undefined;
  const visible = Boolean(presented && stage);
  const waiting = Boolean(staging) || presented?.artboard.id !== artboard.id;
  const viewport = presented?.record?.viewport ?? presented?.artboard.viewport;
  const shownArtboard = presented?.artboard ?? artboard;
  const pageArtboardIds = artboards.map(({ value }) => value).filter(board => board.pageId === shownArtboard.pageId)
    .sort((a, b) => a.order - b.order).map(board => board.id);
  const pageIndex = pageArtboardIds.indexOf(shownArtboard.id);
  const pageLength = pageArtboardIds.length;
  const approvalItem = approval.get(shownArtboard.id);
  const status = (approvalItem ? approvalItem.approval : shownArtboard.approval)?.status;
  const statusLabel = approvalItem?.statusDetails?.explicit
    ? workflowStatusName(approvalItem.statusDetails, workflowText)
    : approvalStatusLabel(status);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      restoreFocusWithoutCanvasPan(() => dialog.close());
      // Let Workbench remove inert before restoring focus to the trigger.
      queueMicrotask(() => {
        if (!dialog.open && trigger instanceof HTMLElement && trigger.isConnected) {
          restoreFocusWithoutCanvasPan(() => trigger.focus({ preventScroll: true }));
        }
      });
    };
  }, []);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    let previous: typeof stage;
    return observeSurfacePixelGrid(element, (bounds, dpr) => {
      const last = previous?.bounds;
      if (previous?.dpr === dpr && last && last.x === bounds.x && last.y === bounds.y &&
        last.width === bounds.width && last.height === bounds.height) return;
      const next = { bounds, dpr };
      // The resize step runs before animation callbacks. Publish the iframe layout in that same step.
      if (previous) flushSync(() => setStage(next));
      else setStage(next);
      previous = next;
    });
  }, []);

  useLayoutEffect(() => {
    if (waiting) return startFullscreenPlayDeadline(() => setTimedOutArtboard(artboard.id));
  }, [artboard.id, waiting]);

  useLayoutEffect(() => {
    if (staging && !staging.record) setPresented(staging);
  }, [staging]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog?.open && !dialog.contains(document.activeElement)) closeRef.current?.focus({ preventScroll: true });
  }, [presented?.key, presented?.record]);

  const navigate = (targetId: string) => {
    setDiagnostic("");
    setTimedOutArtboard(undefined);
    onNavigateArtboard(targetId);
  };

  const navigable = presented?.artboard.id === artboard.id;
  const handleNavigate = (sourceId: string, event: PreviewNavigateArtboard) => {
    if (!navigable || sourceId !== artboard.id || sourceId === event.targetArtboardId || !transitions) return;
    if (!Object.hasOwn(transitions.artboardNames, event.targetArtboardId)) {
      setDiagnostic(localized("Целевой экран «%1» не найден в проекте.", event.targetArtboardId));
      return;
    }
    setHistory(previous => ({ back: pushFullscreenPlayHistory(previous.back, sourceId), forward: [] }));
    navigate(event.targetArtboardId);
  };

  const handleBack = () => {
    const previous = history.back.at(-1);
    if (!navigable || !previous || !transitions) return;
    const { target, remaining } = popFullscreenPlayHistory(history.back, transitions.artboardNames);
    if (remaining.length === 0 && document.activeElement === backRef.current) {
      closeRef.current?.focus({ preventScroll: true });
    }
    if (!target) {
      setHistory({ ...history, back: remaining });
      setDiagnostic(localized("Предыдущий экран «%1» больше не найден.", previous));
      return;
    }
    setHistory({ back: remaining, forward: pushFullscreenPlayHistory(history.forward, artboard.id) });
    navigate(target);
  };

  function stepPage(delta: -1 | 1) {
    if (!navigable || pageLength <= 1 || pageIndex < 0) return;
    const target = pageArtboardIds[(pageIndex + delta + pageLength) % pageLength];
    if (!target) return;
    setHistory({ back: [], forward: [] });
    navigate(target);
  }

  function handleForward() {
    if (!navigable) return;
    if (history.forward.length && transitions) {
      const { target, remaining } = popFullscreenPlayHistory(history.forward, transitions.artboardNames);
      if (target) {
        setHistory({ back: pushFullscreenPlayHistory(history.back, artboard.id), forward: remaining });
        navigate(target);
        return;
      }
      setHistory({ ...history, forward: [] });
    }
    stepPage(1);
  }

  const onHistoryShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!dialogRef.current?.open || event.defaultPrevented || event.isComposing || isTypingTarget(event.target)) return;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (event.key === "ArrowLeft") handleBack();
    else handleForward();
  });
  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => onHistoryShortcut(event);
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="fullscreen-play-overlay"
      aria-modal="true"
      aria-label={`${t("fullscreenPlay")}: ${presented?.artboard.name ?? artboard.name}`}
      data-testid="fullscreen-play-overlay"
      data-artboard-id={presented?.artboard.id}
      data-pending={!visible || undefined}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => {
        // Let the browser traverse the live document between the two focus boundaries.
        if (event.key === "Tab" && !presented?.record) trapModalFocus(event, dialogRef.current, dialogId);
      }}
    >
      {presented?.record && <span className="fullscreen-play-focus-boundary" tabIndex={0} onFocus={() => {
        const preview = stageRef.current?.querySelector<HTMLIFrameElement>(".fullscreen-play-frame:not([inert]) iframe");
        (preview ?? closeRef.current)?.focus({ preventScroll: true });
      }} />}
      <header className="fullscreen-play-bar">
        <div className="fullscreen-play-meta">
          <Button ref={backToCanvasRef} variant="ghost" icon="arrowLeft" aria-label={t("backToCanvas")}
            data-tooltip={t("backToCanvas")} onClick={onClose}>
            <span className="fullscreen-play-back-label">{t("backToCanvas")}</span>
          </Button>
          {history.back.length > 0 && (
            <IconButton ref={backRef} aria-label={t("backShort")} data-tooltip={t("backShort")}
              icon={<Icon name="undo" />} onClick={handleBack} />
          )}
        </div>
        <div className="fullscreen-play-meta">
          {pageLength > 1 && <IconButton aria-label={t("previousScreen")} data-tooltip={t("previousScreen")}
            icon={<Icon name="arrow" className="fullscreen-play-back-chevron" />} disabled={!visible} onClick={() => stepPage(-1)} />}
          <div className="fullscreen-play-heading">
            <strong className="truncate">{shownArtboard.name}</strong>
            {pageIndex >= 0
              ? <small className="muted">{pageIndex + 1} / {pageLength}</small>
              : viewport && <small className="muted">{viewport.width} × {viewport.height}</small>}
          </div>
          {(pageLength > 1 || history.forward.length > 0) && <IconButton aria-label={t("nextScreen")} data-tooltip={t("nextScreen")}
            icon={<Icon name="arrow" />} disabled={!visible} onClick={handleForward} />}
        </div>
        <div className="fullscreen-play-meta">
          <Badge size="sm" tone={status ? statusTone[status] : "neutral"} data-tooltip={statusLabel}
            className="fullscreen-play-status" data-testid="fullscreen-play-status">
            <span className="truncate">{statusLabel}</span>
          </Badge>
          <IconButton ref={closeRef} aria-label={t("exitFullscreen")} data-tooltip={t("exitFullscreen")}
            icon={<Icon name="close" />} onClick={onClose} />
        </div>
      </header>
      <div ref={stageRef} className="fullscreen-play-stage">
        {!visible && <small className="fullscreen-play-loading muted" role="status">{t("loadingPreview")}</small>}
        {stage && [presented, staging].map(frame => frame && (
          <FullscreenPlayFrame
            key={frame.key}
            frame={frame}
            stage={stage}
            staging={frame === staging}
            onReady={next => setPresented(current => frame === staging || current?.key === next.key ? next : current)}
            transitions={transitions}
            onNavigate={handleNavigate}
            onBack={handleBack}
            onForward={handleForward}
            onClose={onClose}
            onDiagnostic={setDiagnostic}
            onGrantExpired={onGrantExpired}
          />
        ))}
      </div>
      {diagnostic && <Toast className="fullscreen-play-diagnostic" variant="compact" elevation="lift" role="status">
        {diagnostic}
      </Toast>}
      {presented?.record && <span className="fullscreen-play-focus-boundary" tabIndex={0} onFocus={() => {
        backToCanvasRef.current?.focus({ preventScroll: true });
      }} />}
    </dialog>
  );
}

function FullscreenPlayFrame({
  frame, stage, staging, onReady, transitions, onNavigate, onBack, onForward, onClose, onDiagnostic, onGrantExpired,
}: {
  frame: PlayFrame;
  stage: { bounds: Rect; dpr: number };
  staging: boolean;
  onReady: (frame: PlayFrame) => void;
  transitions: Props["transitions"];
  onNavigate: (sourceId: string, event: PreviewNavigateArtboard) => void;
  onBack: () => void;
  onForward: () => void;
  onClose: Props["onClose"];
  onDiagnostic: (message: string) => void;
  onGrantExpired: Props["onGrantExpired"];
}) {
  const { t } = useWorkbenchLanguage();
  const { artboard, record } = frame;
  const viewport = record?.viewport ?? artboard.viewport;
  const layout = fullscreenPlayLayout(stage.bounds, viewport, stage.dpr);
  if (!layout) return null;
  const radius = artboard.borderRadius ?? DEFAULT_ARTBOARD_BORDER_RADIUS;
  const paperStyle = {
    ...layout.displaySize,
    borderRadius: radius * layout.zoom,
    "--artboard-frame-radius": `${radius * layout.layoutZoom}px`,
    "--fullscreen-preview-width": `${viewport.width}px`,
    "--fullscreen-preview-height": `${viewport.height}px`,
    "--fullscreen-preview-zoom": layout.layoutZoom,
    "--fullscreen-preview-scale": layout.displayScale,
  };

  return (
    <div className="fullscreen-play-frame" inert={staging || undefined} style={{ translate: `${layout.x}px ${layout.y}px` }}>
      <div className="fullscreen-play-paper" style={paperStyle} data-actual-size={layout.zoom === 1}>
        {record ? (
          <Preview
            record={record}
            viewport={{ width: viewport.width * layout.layoutZoom, height: viewport.height * layout.layoutZoom }}
            layer={staging ? "staging" : "current"}
            onDocumentReady={staging ? () => onReady(frame) : undefined}
            onReadiness={readiness => {
              if (readiness.status === "error") onReady({ ...frame, record: undefined });
            }}
            active={!staging}
            mode="view"
            regionMode={false}
            selected={null}
            title={`${t("previewPrefix")}: ${artboard.name}`}
            onSelect={() => false}
            onTree={() => undefined}
            onRegion={() => undefined}
            onEscape={onClose}
            onNavigateForward={onForward}
            onDiagnostic={onDiagnostic}
            onGrantExpired={onGrantExpired}
            onScroll={() => undefined}
            onPan={() => undefined}
            onWheel={() => undefined}
            onPanCancel={() => undefined}
            {...(transitions && {
              transitions: buildPreviewTransitionRules(artboard, transitions.artboardNames, transitions.optimisticTransitions),
              transitionTargets: transitions.artboardNames,
              onNavigate,
              onNavigateBack: onBack,
            })}
          />
        ) : (
          <div className="artboard-placeholder">
            <div className="frame-empty">
              <Icon name="info" size={24} />
              <span>{t("previewUnavailable")}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
