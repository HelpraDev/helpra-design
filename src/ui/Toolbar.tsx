import { Button as UiButton, FloatingPill } from "@helpra/ui/primitives";
import type { PointerEvent } from "react";
import { hasProjectPermission } from "./external/useProjectAccess.js";
import { localized } from "./localizedCopy.js";
import type { PreviewMode } from "../contracts/render.js";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { DrawingColorToken } from "../contracts/review.js";
import { SlidingRail } from "./SlidingRail.js";
import { Button } from "./primitives.js";
import type { DesignClient } from "./api.js";
import { DRAWING_COLORS, DRAWING_WIDTHS, drawingFontSize, eraserRadiusForWidth } from "./drawing/drawingUtils.js";
import type { DrawingTool } from "./drawing/shapePoints.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

interface Props {
  client: DesignClient;
  mode: PreviewMode;
  onMode: (mode: PreviewMode) => void;
  panMode: boolean;
  moveMode: boolean;
  onMove?: () => void;
  onPan: () => void;
  regionMode: boolean;
  onRegion: () => void;
  annotationTool: AnnotationValue["kind"] | null;
  canCreateAnnotation: boolean;
  onAnnotationTool: (kind: AnnotationValue["kind"]) => void;
  pencilMode: boolean;
  pencilComposerOpen: boolean;
  pencilEraser: boolean;
  pencilTool: DrawingTool;
  pencilColor: DrawingColorToken;
  pencilWidth: number;
  canConfirmDrawing: boolean;
  onPencilEraserToggle: () => void;
  onPencilTool: (tool: DrawingTool) => void;
  onPencilColor: (color: DrawingColorToken) => void;
  onPencilWidth: (width: number) => void;
  onPencilConfirm: () => void;
  onPencilCancel: () => void;
  addingArtboard?: boolean;
  canCreateArtboard?: boolean;
  onAddArtboard?: () => void;
}
export function Toolbar({
  client,
  mode,
  onMode,
  panMode, moveMode, onMove,
  onPan,
  regionMode,
  onRegion,
  annotationTool,
  canCreateAnnotation,
  onAnnotationTool,
  pencilMode,
  pencilComposerOpen,
  pencilEraser,
  pencilTool,
  pencilColor,
  pencilWidth,
  canConfirmDrawing,
  onPencilEraserToggle,
  onPencilTool,
  onPencilColor,
  onPencilWidth,
  onPencilConfirm,
  onPencilCancel,
  addingArtboard = false,
  canCreateArtboard = false,
  onAddArtboard,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const sizeLabel = pencilEraser ? "eraserSize" : pencilTool === "text" ? "drawingTextSize" : "drawingWidth";
  function preserveTextFocus(event: PointerEvent<HTMLButtonElement>) {
    if (event.button === 0 && document.activeElement?.matches(".drawing-text-input")) event.preventDefault();
  }
  const canDraw = client.can("design_create_comment") && hasProjectPermission(client, "drawing.annotate");
  const isPointerActive =
    mode === "inspect" && !moveMode && !panMode && !regionMode && !annotationTool && !pencilMode && !addingArtboard;

  return (
    <div className="editor-toolbar">
      <FloatingPill surface="float" elevation="lift" className="editor-tools" role="toolbar" aria-label={localized("Инструменты редактора")}>
        <Button
          variant="ghost"
          icon="pointer"
          aria-label={t("toolSelect")}
          data-tooltip={`${t("toolSelect")} (V)`}
          className={isPointerActive ? "tool-active" : ""}
          aria-pressed={isPointerActive}
          onClick={() => onMode("inspect")}
        />
        <Button
          variant="ghost"
          icon="hand"
          aria-label={t("toolHand")}
          data-tooltip={`${t("toolHand")} (H)`}
          className={panMode ? "tool-active" : ""}
          aria-pressed={panMode}
          onClick={onPan}
        />
        {onMove && <Button variant="ghost" icon="move" aria-label={t("toolMoveArtboards")}
          data-tooltip={`${t("toolMoveArtboards")} (M)`} aria-pressed={moveMode}
          className={moveMode ? "tool-active" : ""} onClick={onMove} />}
        {client.can("design_mutate_annotation") && <span className="divider" />}
        {client.can("design_mutate_annotation") &&
          (
            [
              { kind: "text", title: t("toolText"), icon: "text" },
              { kind: "note", title: t("toolNote"), icon: "note" },
            ] as const
          ).map((tool) => (
            <Button
              key={tool.kind}
              variant="ghost"
              icon={tool.icon}
              aria-label={tool.title}
              data-tooltip={tool.title}
              aria-pressed={annotationTool === tool.kind}
              disabled={!canCreateAnnotation}
              className={annotationTool === tool.kind ? "tool-active" : ""}
              onClick={() => onAnnotationTool(tool.kind)}
            />
          ))}
        {canDraw && (
          <div className="drawing-tools-segment">
            <span className="divider" role="separator" aria-orientation="vertical" />
            <SlidingRail className="drawing-tools" data-testid="drawing-tools" role="group" aria-label={t("drawingTools")}>
              {([
                { kind: "freehand", icon: "pencil", label: "toolPencil", id: "tool-pencil" },
                { kind: "line", icon: "line", label: "toolDrawingLine", id: "pencil-line" },
                { kind: "arrow", icon: "drawingArrow", label: "toolDrawingArrow", id: "pencil-arrow" },
                { kind: "rectangle", icon: "rectangle", label: "toolDrawingRectangle", id: "pencil-rectangle" },
                { kind: "ellipse", icon: "ellipse", label: "toolDrawingEllipse", id: "pencil-ellipse" },
                { kind: "text", icon: "drawingText", label: "toolDrawingText", id: "pencil-text" },
              ] as const).map(({ kind, icon, label, id }) => {
                const active = pencilMode && pencilTool === kind && !pencilEraser;
                return (
                  <Button key={kind} variant="ghost" icon={icon} aria-label={t(label)}
                    data-tooltip={kind === "freehand" ? `${t(label)} (P)` : kind === "text" && pencilMode ? `${t(label)} (T)` : t(label)}
                    data-testid={id} aria-pressed={active}
                    className={active ? "tool-active" : ""} onClick={() => onPencilTool(kind)} />
                );
              })}
            </SlidingRail>
            <span className="divider" role="separator" aria-orientation="vertical" />
          </div>
        )}
        <Button
          variant="ghost"
          icon="region"
          aria-label={t("toolRegion")}
          data-tooltip={`${t("toolRegion")} (F)`}
          className={regionMode ? "tool-active" : ""}
          aria-pressed={regionMode}
          onClick={onRegion}
        />
        {canCreateArtboard && onAddArtboard && (
          <Button
            variant="ghost"
            icon="framePlus"
            aria-label={t("toolAddArtboard")}
            data-tooltip={`${t("toolAddArtboard")} (A)`}
            data-testid="tool-add-artboard"
            className={addingArtboard ? "tool-active" : ""}
            aria-pressed={addingArtboard}
            onClick={onAddArtboard}
          />
        )}
      </FloatingPill>
      {pencilMode && !pencilComposerOpen && (
        <FloatingPill surface="float" elevation="lift" className="pencil-controls" data-testid="pencil-controls" role="group" aria-label={t("drawingSettings")}>
          <Button
            variant="ghost"
            icon="eraser"
            aria-label={t("toolEraser")}
            data-tooltip={`${t("toolEraser")} (E)`}
            data-testid="pencil-eraser"
            aria-pressed={pencilEraser}
            className={pencilEraser ? "tool-active" : ""}
            onClick={onPencilEraserToggle}
          />
          <div className="pencil-swatches" role="group" aria-label={t("drawingSettings")}>
            {DRAWING_COLORS.map((swatch, idx) => (
              <UiButton
                key={swatch.token}
                type="button"
                size="sm"
                variant="ghost"
                className={`pencil-swatch ${!pencilEraser && pencilColor === swatch.token ? "active" : ""}`}
                aria-label={`${t(swatch.labelKey)} (${idx + 1})`}
                aria-pressed={!pencilEraser && pencilColor === swatch.token}
                data-color={swatch.token}
                onPointerDown={preserveTextFocus}
                onClick={() => onPencilColor(swatch.token)}
              >
                <span className="pencil-swatch-color" style={{ backgroundColor: swatch.cssVar }} aria-hidden="true" />
              </UiButton>
            ))}
          </div>
          <SlidingRail className="pencil-widths" role="group" aria-label={t(sizeLabel)}>
            {DRAWING_WIDTHS.map(width => {
              const size = pencilEraser ? 2 * eraserRadiusForWidth(width) : pencilTool === "text" ? drawingFontSize(width) : width;
              const label = `${t(sizeLabel)} · ${size} ${t("drawingPixelUnit")}`;
              const active = pencilWidth === width;
              return (
                <Button
                  key={width}
                  variant="ghost"
                  className={`pencil-width ${!pencilEraser && pencilTool === "text" ? "text-size" : ""} ${active ? "tool-active" : ""}`}
                  aria-label={label}
                  data-tooltip={label}
                  data-pencil-width={width}
                  aria-pressed={active}
                  onPointerDown={preserveTextFocus}
                  onClick={() => onPencilWidth(width)}
                >
                  {!pencilEraser && pencilTool === "text" ? size : <span aria-hidden="true" style={{ width: width + 2, height: width + 2 }} />}
                </Button>
              );
            })}
          </SlidingRail>
          <span className="divider" />
          <Button
            variant="ghost"
            icon="check"
            aria-label={t("attachDrawingComment")}
            data-tooltip={`${t("attachDrawingComment")} (Enter)`}
            data-testid="pencil-confirm"
            className="pencil-confirm-btn"
            disabled={!canConfirmDrawing}
            onClick={onPencilConfirm}
          />
          <Button
            variant="ghost"
            icon="close"
            aria-label={t("cancelDrawing")}
            data-tooltip={t("cancelDrawing")}
            data-testid="pencil-cancel"
            onClick={onPencilCancel}
          />
        </FloatingPill>
      )}
    </div>
  );
}
