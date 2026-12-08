import type { ComponentProps, Dispatch, SetStateAction } from "react";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { DesignClient } from "./api.js";
import { drawingWidthForFontSize } from "./drawing/drawingUtils.js";
import { Toolbar } from "./Toolbar.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import type { useCanvasPlacement } from "./useCanvasPlacement.js";
import type { useWorkbenchDrawing } from "./useWorkbenchDrawing.js";
import type { WorkbenchEditor } from "./workbenchTypes.js";

interface Props {
  client: DesignClient;
  editor: WorkbenchEditor;
  changeMode: ComponentProps<typeof Toolbar>["onMode"];
  annotationTool: AnnotationValue["kind"] | null;
  setAnnotationTool: Dispatch<SetStateAction<AnnotationValue["kind"] | null>>;
  annotations: ReturnType<typeof useCanvasAnnotations>;
  movingArtboards: boolean;
  setMoveMode: (move: boolean) => void;
  toggleMoveTool: () => void;
  clearDetachedCommentTarget: () => void;
  placement: ReturnType<typeof useCanvasPlacement>;
  drawing: ReturnType<typeof useWorkbenchDrawing>;
  selectDrawingTool: ComponentProps<typeof Toolbar>["onPencilTool"];
}

export function WorkbenchToolbar({
  client, editor, changeMode, annotationTool, setAnnotationTool, annotations, movingArtboards, setMoveMode,
  toggleMoveTool, clearDetachedCommentTarget, placement, drawing, selectDrawingTool,
}: Props) {
  const { pencilMode, pencilComposerOpen, pencilEraser, pencilTool, styledText, pencilColor, pencilWidth,
    changeDrawingWidth, pencilItems, drawingText, toggleDrawingEraser, changeDrawingColor,
    confirmDrawing, exitPencilMode } = drawing;
  return <Toolbar
    client={client}
    mode={editor.mode}
    onMode={changeMode}
    annotationTool={annotationTool}
    canCreateAnnotation={
      !annotations.readOnly &&
      Boolean(editor.selectedPageId) &&
      !annotations.busy
    }
    onAnnotationTool={(kind) => {
      if (annotations.readOnly) return;
      exitPencilMode();
      setAnnotationTool(annotationTool === kind ? null : kind);
      clearDetachedCommentTarget();
      editor.setMode("inspect");
      editor.setPanMode(false);
      editor.setRegionMode(false);
      editor.setPanel("inspect");
      editor.closeComment();
    }}
    moveMode={movingArtboards}
    onMove={client.can("design_set_artboard_appearance") ? toggleMoveTool : undefined}
    panMode={editor.panMode}
    onPan={() => {
      setMoveMode(false);
      setAnnotationTool(null);
      exitPencilMode();
      editor.setPanMode(!editor.panMode);
      editor.setRegionMode(false);
    }}
    regionMode={editor.regionMode}
    onRegion={() => {
      setAnnotationTool(null);
      exitPencilMode();
      placement.cancelGhost();
      clearDetachedCommentTarget();
      editor.setRegionMode(!editor.regionMode);
      editor.setPanMode(false);
      editor.setMode("comment");
      editor.closeComment();
    }}
    pencilMode={pencilMode}
    pencilComposerOpen={pencilComposerOpen}
    pencilEraser={pencilEraser}
    pencilTool={pencilTool}
    pencilColor={styledText?.colorToken ?? pencilColor}
    pencilWidth={styledText ? drawingWidthForFontSize(styledText.fontSize) : pencilWidth}
    onPencilWidth={changeDrawingWidth}
    canConfirmDrawing={Boolean(pencilItems.length || drawingText.draft)}
    onPencilTool={selectDrawingTool}
    onPencilEraserToggle={toggleDrawingEraser}
    onPencilColor={changeDrawingColor}
    onPencilConfirm={confirmDrawing}
    onPencilCancel={exitPencilMode}
    addingArtboard={placement.ghost?.kind === "create"}
    canCreateArtboard={placement.canCreate}
    onAddArtboard={() => {
      setMoveMode(false);
      setAnnotationTool(null);
      exitPencilMode();
      clearDetachedCommentTarget();
      editor.setPanMode(false);
      editor.setRegionMode(false);
      editor.setMode("inspect");
      editor.closeComment();
      if (placement.ghost?.kind === "create") placement.cancelGhost();
      else placement.startCreateArtboard();
    }}
  />;
}
