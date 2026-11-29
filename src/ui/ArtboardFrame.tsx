import { publicSandbox } from "./publicSandbox.js";
import { backgroundCss } from "./artboardBackground.js";
import { useCallback, useRef, type ComponentProps, type PointerEvent } from "react";
import { Preview } from "./Preview.js";
import type { SceneFrame } from "./scene.js";
import type { FrameRender } from "./useCanvasRenders.js";
import { Icon } from "./primitives.js";
import { ArtboardApprovalChip } from "./approvals/ArtboardApprovalChip.js";
import type { InlineApproval } from "./approvals/useInlineApproval.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

type PreviewProps = ComponentProps<typeof Preview>;
interface Props {
  frame: SceneFrame;
  approvalMenu: InlineApproval;
  active: boolean;
  zoom: number;
  busy: boolean;
  panMode: boolean;
  moveArtboards?: boolean;
  preparing?: boolean;
  playMode?: boolean;
  exportOpen: boolean;
  /** Outside the mount buffer the frame keeps its exact size without a document. */
  mounted: boolean;
  render?: FrameRender;
  preview: Omit<PreviewProps, "record" | "title" | "active">;
  onSelect: (id: string) => void;
  onCloneFrame?: (id: string) => void;
  onStartDragFrame?: (id: string, event: PointerEvent) => void;
  onPlayFrame?: (id: string) => void;
  onExportFrame?: (id: string, trigger: HTMLButtonElement) => void;
  observeFrame: (id: string, element: HTMLElement | null) => void;
}

export function ArtboardFrame({
  frame,
  approvalMenu,
  active,
  zoom,
  busy,
  panMode, moveArtboards, preparing,
  playMode = false,
  exportOpen,
  mounted,
  render,
  preview,
  onSelect,
  onCloneFrame,
  onStartDragFrame,
  onPlayFrame,
  onExportFrame,
  observeFrame,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const titleButton = useRef<HTMLButtonElement>(null);
  const { artboard, position: basePosition, page } = frame;
  const position = basePosition;
  const name = publicSandbox && artboard.id === "sketch" && artboard.name === "Sketch to AI" ? t("sketchToAi") : artboard.name;
  const observe = useCallback(
    (element: HTMLElement | null) => observeFrame(artboard.id, element),
    [observeFrame, artboard.id],
  );
  const record =
    render?.record?.artboardId === artboard.id ? render.record : null;
  const viewport = artboard.viewport;
  const labelScale = 1 / Math.min(zoom, 1);
  const labelWidth = viewport.width / labelScale;
  const dormant = Boolean(record?.previewUrl) && !mounted;
  const borderRadius = artboard.borderRadius ?? 16;
  const isReference = Boolean(artboard.reference?.enabled);

  return (
    <article
      ref={observe}
      className={`artboard ${active ? "active" : ""}`}
      style={{ left: position.x, top: position.y, width: viewport.width }}
      aria-label={`${t("artboard")} ${name}`}
      data-artboard-id={artboard.id}
      data-page-id={page.id}
      data-compact={labelWidth < 220}
      data-tiny={viewport.width * zoom < 80}
      data-preview-status={
        dormant ? "dormant" : record?.previewUrl ? "live" : (render?.status ?? "waiting")
      }
    >
      <header
        className={`artboard-label ${!playMode && onStartDragFrame ? "draggable" : ""}`}
        style={{
          fontSize: 12 * labelScale,
          gap: 8 * labelScale,
          paddingBottom: 8 * labelScale,
        }}
        onPointerDown={(event) => {
          if (playMode || !onStartDragFrame) return;
          if (
            !(event.target instanceof Element) ||
            event.target.closest('button:not(.frame-title), [role="button"]:not(.frame-title), a, input')
          ) {
            return;
          }
          onStartDragFrame(artboard.id, event);
        }}
      >
        <button
          ref={titleButton}
          className="frame-title"
          data-tooltip={`${name} · ${viewport.width} × ${viewport.height}${active && busy ? ` · ${t("updatingShort")}` : ""}`}
          onClick={() => onSelect(artboard.id)}
        >
          <span className="truncate">{name}</span>
        </button>
        {isReference && (
          <span
            className="artboard-reference-badge"
            data-testid="artboard-reference-badge"
            data-tooltip={artboard.reference?.note || t("referenceLabel")}
          >
            <Icon name="star" size={11} />
            <span>{t("referenceLabel")}</span>
          </span>
        )}
        {!playMode && onCloneFrame && (
          <button
            type="button"
            className="frame-action"
            data-testid="artboard-clone-btn"
            aria-label={t("cloneArtboard")}
            data-tooltip={t("cloneArtboard")}
            style={{ width: 20 * labelScale, height: 20 * labelScale, padding: 3 * labelScale }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onCloneFrame(artboard.id);
            }}
          >
            <Icon name="copy" size={14} />
          </button>
        )}
        {!playMode && onPlayFrame && (
          <button
            type="button"
            className="frame-action"
            aria-label={t("playFrame")}
            data-tooltip={t("playFrame")}
            style={{ width: 20 * labelScale, height: 20 * labelScale, padding: 3 * labelScale }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onPlayFrame(artboard.id);
            }}
          >
            <Icon name="play" size={14} />
          </button>
        )}
        {!playMode && onExportFrame && (
          <button
            type="button"
            className="frame-action"
            aria-label={t("exportFrame")}
            aria-haspopup="menu"
            aria-expanded={exportOpen}
            data-tooltip={t("exportFrame")}
            style={{ width: 20 * labelScale, height: 20 * labelScale, padding: 3 * labelScale }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onExportFrame(artboard.id, event.currentTarget);
            }}
          >
            <Icon name="download" size={14} />
          </button>
        )}
        <ArtboardApprovalChip artboard={artboard} labelScale={labelScale} menu={approvalMenu} disabled={playMode} />
      </header>
      <div
        className="artboard-paper"
        onClick={(event) => {
          if (preview.mode !== "inspect" || preview.regionMode || panMode || moveArtboards) return;
          const target = event.target;
          if (target === event.currentTarget || target instanceof HTMLElement && target.classList.contains("preview-host")) onSelect(artboard.id);
        }}
        style={{ width: viewport.width, height: viewport.height, borderRadius, background: artboard.background ? backgroundCss(artboard.background) : preparing ? "var(--panel)" : undefined }}
      >
        {dormant ? (
          <button
            className="artboard-placeholder dormant"
            aria-label={`${t("selectFrame")}: ${artboard.name}`}
            onClick={() => onSelect(artboard.id)}
          />
        ) : record?.previewUrl ? (
          <Preview key={record.channelId + "/" + record.renderId}
            {...preview}
            onSelect={(node, context) => {
              if (publicSandbox && !active && preview.mode === "inspect") titleButton.current?.focus({ preventScroll: true });
              return preview.onSelect(node, context);
            }}
            record={record}
            viewport={viewport}
            active={active}
            hideLoading={preparing}
            title={`${t("previewPrefix")}: ${artboard.name}`}
          />
        ) : preparing && render?.status !== "error" ? null : (
          <button
            className="artboard-placeholder"
            aria-label={`${t("selectFrame")}: ${artboard.name}`}
            onClick={() => onSelect(artboard.id)}
          >
            <div
              className="frame-empty"
              style={{ transform: `scale(${labelScale})` }}
            >
              <Icon
                name={render?.status === "error" ? "info" : "grid"}
                size={24}
              />
              <span data-tooltip={render?.error}>
                {render?.status === "error" ? t("previewUnavailable") : t("loadingShort")}
              </span>
            </div>
          </button>
        )}
        {panMode && <div className="pan-catcher" />}
        {moveArtboards && <div className="artboard-move-overlay" aria-hidden="true"
          onPointerDown={event => onStartDragFrame?.(artboard.id, event)} />}
      </div>
    </article>
  );
}
