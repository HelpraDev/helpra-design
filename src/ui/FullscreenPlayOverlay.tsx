import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Artboard } from "../contracts/project.js";
import type { PreviewNavigateArtboard } from "../contracts/render.js";
import type { FrameRender } from "./useCanvasRenders.js";
import { Preview } from "./Preview.js";
import { Button, Icon } from "./primitives.js";
import { buildPreviewTransitionRules } from "./transitions/transitionUtils.js";
import type { useScreenTransitions } from "./transitions/useScreenTransitions.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

interface Props {
  artboard: Artboard;
  render?: FrameRender;
  transitions?: ReturnType<typeof useScreenTransitions>;
  onNavigateArtboard: (targetArtboardId: string) => void;
  onDiagnostic: (message: string) => void;
  onClose: () => void;
}

export function FullscreenPlayOverlay({
  artboard,
  render,
  transitions,
  onNavigateArtboard,
  onDiagnostic,
  onClose,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const stageRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [scale, setScale] = useState(1);

  const record = render?.record?.artboardId === artboard.id ? render.record : null;
  const viewport = record?.viewport ?? artboard.viewport;
  const borderRadius = artboard.borderRadius ?? 16;

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const recompute = () => {
      const box = stage.getBoundingClientRect();
      const pad = 48;
      const availW = Math.max(120, box.width - pad);
      const availH = Math.max(120, box.height - pad);
      setScale(Math.min(1, availW / viewport.width, availH / viewport.height));
    };
    recompute();
    const observer = new ResizeObserver(recompute);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [viewport.width, viewport.height]);

  const handleNavigate = (sourceId: string, event: PreviewNavigateArtboard) => {
    const navigated = transitions?.navigateToArtboard(sourceId, event) ?? false;
    if (navigated) onNavigateArtboard(event.targetArtboardId);
  };

  const handleBack = () => {
    const previousId = transitions?.history.at(-1)?.artboardId;
    if (transitions?.goBack() && previousId) {
      onNavigateArtboard(previousId);
    }
  };

  return (
    <div
      className="fullscreen-play-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${t("fullscreenPlay")}: ${artboard.name}`}
      data-testid="fullscreen-play-overlay"
      data-artboard-id={artboard.id}
    >
      <header className="fullscreen-play-bar">
        <div className="fullscreen-play-meta">
          {transitions && transitions.history.length > 0 && (
            <Button variant="ghost" icon="arrowLeft" onClick={handleBack}>
              {t("backShort")}
            </Button>
          )}
          <strong className="truncate">{artboard.name}</strong>
          <small className="muted">
            {viewport.width} × {viewport.height}
          </small>
        </div>
        <Button
          ref={closeRef}
          variant="ghost"
          icon="close"
          aria-label={t("exitFullscreen")}
          onClick={onClose}
        >
          {t("close")}
        </Button>
      </header>
      <div ref={stageRef} className="fullscreen-play-stage">
        <div
          className="fullscreen-play-frame"
          style={{
            width: Math.round(viewport.width * scale),
            height: Math.round(viewport.height * scale),
          }}
        >
          <div
            className="fullscreen-play-paper"
            style={{
              width: viewport.width,
              height: viewport.height,
              borderRadius,
              transform: `scale(${scale})`,
              transformOrigin: "top left",
            }}
          >
            {record?.previewUrl ? (
              <Preview
                key={`fs:${record.channelId}/${record.renderId}`}
                record={record}
                active
                mode="view"
                regionMode={false}
                selected={null}
                title={`${t("previewPrefix")}: ${artboard.name}`}
                onSelect={() => false}
                onTree={() => undefined}
                onRegion={() => undefined}
                onEscape={onClose}
                onDiagnostic={onDiagnostic}
                onScroll={() => undefined}
                onPan={() => undefined}
                onZoomWheel={() => undefined}
                onWheel={() => undefined}
                onPanCancel={() => undefined}
                {...(transitions
                  ? {
                      transitions: buildPreviewTransitionRules(
                        artboard,
                        transitions.artboardNames,
                        transitions.optimisticTransitions,
                      ),
                      transitionTargets: transitions.artboardNames,
                      onNavigate: handleNavigate,
                      onNavigateBack: handleBack,
                    }
                  : {})}
              />
            ) : (
              <div className="artboard-placeholder">
                <div className="frame-empty">
                  <Icon name={render?.status === "error" ? "info" : "grid"} size={24} />
                  <span>
                    {render?.status === "error" ? t("previewUnavailable") : t("loadingShort")}
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
