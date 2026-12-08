import { Button as UiButton } from "@helpra/ui/primitives";
import { publicSandbox } from "./publicSandbox.js";
import { backgroundCss } from "./artboardBackground.js";
import { memo, useCallback, useMemo, useRef, type ComponentProps, type CSSProperties, type PointerEvent } from "react";
import { BufferedPreview } from "./BufferedPreview.js";
import type { Preview } from "./Preview.js";
import type { SceneFrame } from "./scene.js";
import type { DisplayedFrame, PresentFrame } from "./canvas-render-state.js";
import { IconButton, Icon } from "./primitives.js";
import { ArtboardApprovalChip } from "./approvals/ArtboardApprovalChip.js";
import type { InlineApproval } from "./approvals/useInlineApproval.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { artboardPositionStyle, type CanvasPixelGrid } from "./camera.js";
import type { CameraStore } from "./cameraStore.js";
import { artboardPreviewLayout } from "./useArtboardRenderZoom.js";
import { DEFAULT_ARTBOARD_BORDER_RADIUS } from "../contracts/artboard-appearance.js";

type PreviewProps = ComponentProps<typeof Preview>;
export type SharedPreviewProps = Omit<
  PreviewProps,
  "record" | "title" | "active" | "selected" | "selectRequest" | "markerNodes" | "treeWanted" | "transitions" | "live" | "onCanvasSelection" | "onPan"
> & { onPresented?: PresentFrame };

const LABEL_STYLE: CSSProperties = {
  fontSize: "calc(12px * var(--artboard-label-scale, var(--label-scale, 1)))",
  gap: "calc(8px * var(--artboard-label-scale, var(--label-scale, 1)))",
  paddingBottom: "calc(8px * var(--artboard-label-scale, var(--label-scale, 1)))",
};

const ACTION_BTN_STYLE = {
  width: "calc(20px * var(--artboard-label-scale, var(--label-scale, 1)))",
  height: "calc(20px * var(--artboard-label-scale, var(--label-scale, 1)))",
  padding: "calc(3px * var(--artboard-label-scale, var(--label-scale, 1)))",
} as const;

const EMPTY_SCALE_STYLE: CSSProperties = {
  transform: "scale(var(--artboard-label-scale, var(--label-scale, 1)))",
};

interface Props {
  frame: SceneFrame;
  cameraStore: CameraStore;
  pixelGrid: CanvasPixelGrid;
  renderZoom: number;
  dpr: number;
  approvalMenu: InlineApproval;
  active: boolean;
  groupMember?: boolean;
  dragGroup?: boolean;
  onToggleSelection?: (id: string) => void;
  busy: boolean;
  panMode: boolean;
  moveArtboards?: boolean;
  preparing?: boolean;
  playMode?: boolean;
  exportOpen: boolean;
  /** Outside the mount buffer the frame keeps its exact size without a document. */
  mounted: boolean;
  holdPreview: boolean;
  render?: DisplayedFrame;
  previewShared: SharedPreviewProps;
  previewSelected: PreviewProps["selected"];
  previewSelectRequest?: PreviewProps["selectRequest"];
  previewMarkerNodes?: PreviewProps["markerNodes"];
  previewTreeWanted: boolean;
  previewTransitions?: PreviewProps["transitions"];
  previewLive?: PreviewProps["live"];
  onPreviewCanvasSelection: PreviewProps["onCanvasSelection"];
  onPreviewPan: PreviewProps["onPan"];
  onSelect: (id: string) => void;
  onCloneFrame?: (id: string) => void;
  cloneBusy?: boolean;
  onStartDragFrame?: (id: string, event: PointerEvent) => void;
  onPlayFrame?: (id: string, opener?: HTMLElement) => void;
  onExportFrame?: (id: string, trigger: HTMLButtonElement) => void;
  observeFrame: (id: string, element: HTMLElement | null) => void;
}

export const ArtboardFrame = memo(function ArtboardFrame({
  frame,
  cameraStore,
  pixelGrid,
  renderZoom, dpr,
  approvalMenu,
  active,
  groupMember, dragGroup, onToggleSelection,
  busy,
  panMode, moveArtboards, preparing,
  playMode = false,
  exportOpen,
  mounted, holdPreview,
  render,
  previewShared,
  previewSelected,
  previewSelectRequest,
  previewMarkerNodes,
  previewTreeWanted,
  previewTransitions,
  previewLive,
  onPreviewCanvasSelection,
  onPreviewPan,
  onSelect,
  onCloneFrame,
  cloneBusy,
  onStartDragFrame,
  onPlayFrame,
  onExportFrame,
  observeFrame,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const titleButton = useRef<HTMLButtonElement>(null);
  const { artboard, page } = frame;
  const name = publicSandbox && artboard.id === "sketch" && artboard.name === "Sketch to AI" ? t("sketchToAi") : artboard.name;
  const observe = useCallback(
    (element: HTMLElement | null) => observeFrame(artboard.id, element),
    [observeFrame, artboard.id],
  );
  const previewMode = previewShared.mode;
  const previewOnSelect = previewShared.onSelect;
  const handlePreviewSelect = useCallback<PreviewProps["onSelect"]>(
    (node, context) => {
      if (publicSandbox && !active && previewMode === "inspect") titleButton.current?.focus({ preventScroll: true });
      return previewOnSelect(node, context);
    },
    [active, previewMode, previewOnSelect],
  );
  const record =
    render?.record?.artboardId === artboard.id ? render.record : null;
  const viewport = artboard.viewport;
  const previewLayout = useMemo(() => artboardPreviewLayout(viewport, renderZoom, dpr),
    [viewport, renderZoom, dpr]);
  // Read live camera without subscribing so single-frame re-renders never overwrite imperative transforms.
  const camera = cameraStore.get();
  const positionStyle = artboardPositionStyle(frame.position, camera, pixelGrid);
  const labelWidth = viewport.width * Math.min(camera.zoom, 1);
  const dormant = Boolean(record?.previewUrl) && !mounted;
  const borderRadius = artboard.borderRadius ?? DEFAULT_ARTBOARD_BORDER_RADIUS;
  const isReference = Boolean(artboard.reference?.enabled);
  const referenceScale = isReference ? viewport.width / Math.max(60, labelWidth) : undefined;
  // Three 20px actions and their gaps need more room when both chips are present.
  const tinyWidth = isReference ? 160 : 80;

  return (
    <article
      ref={observe}
      className={`artboard ${active ? "active" : ""}`}
      style={{
        "--artboard-x": positionStyle["--artboard-x"],
        "--artboard-y": positionStyle["--artboard-y"],
        width: viewport.width,
        '--artboard-height': `${viewport.height}px`,
        '--artboard-frame-radius': `${borderRadius}px`,
        '--artboard-render-zoom': previewLayout.zoom,
        '--artboard-preview-width': `${previewLayout.size.width}px`,
        '--artboard-preview-height': `${previewLayout.size.height}px`,
        ...(referenceScale !== undefined ? {
          '--artboard-label-scale': referenceScale,
          '--artboard-glyph-size': `${Math.round(13 * referenceScale)}px`,
        } : {}),
        ...(positionStyle.transform ? { transform: positionStyle.transform } : {}),
      } as CSSProperties}
      aria-label={`${t("artboard")} ${name}`}
      data-artboard-id={artboard.id}
      data-play-mode={playMode || undefined}
      data-page-id={page.id}
      data-multiselect-member={groupMember ? '' : undefined}
      data-compact={labelWidth < 220}
      data-tiny={viewport.width * camera.zoom < tinyWidth}
      data-preview-status={
        dormant ? "dormant" : record?.previewUrl ? "live" : (render?.status ?? "waiting")
      }
    >
      <header
        data-surface="bg"
        className={`artboard-label ${!playMode && onStartDragFrame ? "draggable" : ""}`}
        style={LABEL_STYLE}
        onPointerDown={(event) => {
          if (playMode || panMode || !onStartDragFrame || (event.shiftKey && onToggleSelection)) return;
          if (
            !(event.target instanceof Element) ||
            event.target.closest('button:not(.frame-title), [role="button"]:not(.frame-title), a, input')
          ) {
            return;
          }
          onStartDragFrame(artboard.id, event);
        }}
      >
        <UiButton variant="ghost" size="sm"
          ref={titleButton}
          className="frame-title"
          data-tooltip={`${name} · ${viewport.width} × ${viewport.height}${active && busy ? ` · ${t("updatingShort")}` : ""}`}
          onClick={(event) => {
            if (event.shiftKey && onToggleSelection) onToggleSelection(artboard.id);
            else if (!panMode) onSelect(artboard.id);
          }}
        >
          <span className="truncate">{name}</span>
        </UiButton>
        {isReference && (
          <span
            className="artboard-reference-badge"
            data-testid="artboard-reference-badge"
            data-tooltip={artboard.reference?.note || t("referenceLabel")}
            role="img"
            aria-label={t("referenceLabel")}
          >
            <Icon name="star" size={11} />
            <span className="artboard-reference-label">{t("referenceLabel")}</span>
          </span>
        )}
        {onCloneFrame && (
          <IconButton size="sm"
            type="button"
            className="frame-action"
            data-testid="artboard-clone-btn"
            disabled={cloneBusy}
            aria-label={t("cloneArtboard")}
            data-tooltip={t("cloneArtboard")}
            style={ACTION_BTN_STYLE}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onCloneFrame(artboard.id);
            }} icon={<Icon name="copy" size={14} />} />
        )}
        {onPlayFrame && (
          <IconButton size="sm"
            type="button"
            className="frame-action"
            aria-label={t("playFrame")}
            data-tooltip={t("playFrame")}
            style={ACTION_BTN_STYLE}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onPlayFrame(artboard.id, event.currentTarget);
            }} icon={<Icon name="play" size={14} />} />
        )}
        {onExportFrame && (
          <IconButton size="sm"
            type="button"
            className="frame-action"
            aria-label={t("exportFrame")}
            aria-haspopup="menu"
            aria-expanded={exportOpen}
            data-tooltip={t("exportFrame")}
            style={ACTION_BTN_STYLE}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onExportFrame(artboard.id, event.currentTarget);
            }} icon={<Icon name="download" size={14} />} />
        )}
        <ArtboardApprovalChip artboard={artboard} menu={approvalMenu} disabled={playMode} />
      </header>
      <div
        className="artboard-paper"
        data-artboard-background={artboard.background ? "" : undefined}
        onClick={(event) => {
          if (previewShared.mode !== "inspect" || previewShared.regionMode || panMode || moveArtboards) return;
          const target = event.target;
          if (target === event.currentTarget || target instanceof HTMLElement && target.matches(".preview-stack, .preview-host")) {
            if (event.shiftKey && onToggleSelection) onToggleSelection(artboard.id);
            else onSelect(artboard.id);
          }
        }}
        style={{ width: viewport.width, height: viewport.height,
          background: artboard.background ? backgroundCss(artboard.background) : preparing ? "var(--panel)" : undefined }}
      >
        {dormant ? (
          <UiButton variant="ghost" size="sm"
            className="artboard-placeholder dormant"
            aria-label={`${t("selectFrame")}: ${artboard.name}`}
            onClick={event => event.shiftKey && onToggleSelection ? onToggleSelection(artboard.id) : onSelect(artboard.id)}
          />
        ) : record?.previewUrl ? (
          <BufferedPreview key={JSON.stringify([record.workingCopyId, record.visibilityVersion])}
            {...previewShared}
            selected={previewSelected}
            selectRequest={previewSelectRequest}
            markerNodes={previewMarkerNodes}
            treeWanted={previewTreeWanted}
            transitions={previewTransitions}
            live={previewLive}
            onCanvasSelection={onPreviewCanvasSelection}
            onPan={onPreviewPan}
            onSelect={handlePreviewSelect}
            record={render?.stagingRecord ?? record}
            hold={holdPreview}
            viewport={viewport}
            active={active}
            hideLoading={preparing}
            title={`${t("previewPrefix")}: ${artboard.name}`}
          />
        ) : preparing && render?.status !== "error" ? null : (
          <UiButton variant="ghost" size="sm"
            className="artboard-placeholder"
            aria-label={`${t("selectFrame")}: ${artboard.name}`}
            onClick={event => event.shiftKey && onToggleSelection ? onToggleSelection(artboard.id) : onSelect(artboard.id)}
          >
            <div
              className="frame-empty"
              style={EMPTY_SCALE_STYLE}
            >
              <Icon
                name={render?.status === "error" ? "info" : "grid"}
                size={24}
              />
              <span data-tooltip={render?.error}>
                {render?.status === "error" ? t("previewUnavailable") : t("loadingShort")}
              </span>
            </div>
          </UiButton>
        )}
        {panMode && <div className="pan-catcher" />}
        {!panMode && (moveArtboards || dragGroup) && <div className="artboard-move-overlay" aria-hidden="true"
          onPointerDown={event => {
            if (event.button === 0 && event.shiftKey && onToggleSelection) {
              event.preventDefault();
              onToggleSelection(artboard.id);
            } else onStartDragFrame?.(artboard.id, event);
          }} />}
      </div>
    </article>
  );
});
