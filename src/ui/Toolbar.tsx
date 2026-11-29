import { localized } from "./localizedCopy.js";
import type { PreviewMode } from "../contracts/render.js";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { DrawingColorToken } from "../contracts/review.js";
import { Button } from "./primitives.js";
import type { DesignClient } from "./api.js";
import { DRAWING_COLORS } from "./drawing/drawingUtils.js";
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
  pencilEraser: boolean;
  pencilColor: DrawingColorToken;
  pencilStrokeCount: number;
  onPencilToggle: () => void;
  onPencilEraserToggle: () => void;
  onPencilColor: (color: DrawingColorToken) => void;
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
  pencilEraser,
  pencilColor,
  pencilStrokeCount,
  onPencilToggle,
  onPencilEraserToggle,
  onPencilColor,
  onPencilConfirm,
  onPencilCancel,
  addingArtboard = false,
  canCreateArtboard = false,
  onAddArtboard,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const canDraw = client.can("design_create_comment");
  const isPointerActive =
    mode === "inspect" && !moveMode && !panMode && !regionMode && !annotationTool && !pencilMode && !addingArtboard;

  return (
    <div
      className={`editor-toolbar ${pencilMode ? "pencil-active" : ""}`}
      role="toolbar"
      aria-label={localized("Инструменты редактора")}
    >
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
      {(client.can("design_mutate_annotation") || canDraw) && <span className="divider" />}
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
        <Button
          variant="ghost"
          icon="pencil"
          aria-label={t("toolPencil")}
          data-tooltip={`${t("toolPencil")} (P)`}
          data-testid="tool-pencil"
          aria-pressed={pencilMode}
          className={pencilMode ? "tool-active" : ""}
          onClick={onPencilToggle}
        />
      )}
      {pencilMode && (
        <div className="pencil-controls" data-testid="pencil-controls" role="group" aria-label={t("toolPencil")}>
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
          <div className="pencil-swatches" role="group" aria-label={t("toolPencil")}>
            {DRAWING_COLORS.map((swatch, idx) => (
              <button
                key={swatch.token}
                type="button"
                className={`pencil-swatch ${!pencilEraser && pencilColor === swatch.token ? "active" : ""}`}
                aria-label={`${t(swatch.labelKey)} (${idx + 1})`}
                aria-pressed={!pencilEraser && pencilColor === swatch.token}
                data-color={swatch.token}
                style={{ background: swatch.cssVar }}
                onClick={() => onPencilColor(swatch.token)}
              />
            ))}
          </div>
          <span className="divider" />
          <Button
            variant="ghost"
            icon="check"
            aria-label={t("attachDrawingComment")}
            data-tooltip={`${t("attachDrawingComment")} (Enter)`}
            data-testid="pencil-confirm"
            className="pencil-confirm-btn"
            disabled={pencilStrokeCount === 0}
            onClick={onPencilConfirm}
          />
          <Button
            variant="ghost"
            icon="close"
            aria-label={t("cancelDrawing")}
            data-tooltip={`${t("cancelDrawing")} (Esc)`}
            data-testid="pencil-cancel"
            onClick={onPencilCancel}
          />
        </div>
      )}
      <span className="divider" />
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
    </div>
  );
}
