import type { ComponentProps, Dispatch, SetStateAction } from "react";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { Thread } from "../contracts/review.js";
import { useCameraZoom, type CameraStore } from "./cameraStore.js";
import { CanvasAnnotations } from "./CanvasAnnotations.js";
import { CommentLayer } from "./CommentLayer.js";
import { nodeAnchor } from "./commentState.js";
import { PencilDrawingSurface, SavedDrawingOverlays } from "./drawing/PencilLayer.js";
import { hasProjectPermission } from "./external/useProjectAccess.js";
import { publicSandbox } from "./publicSandbox.js";
import type { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import type { useScreenTransitions } from "./transitions/useScreenTransitions.js";
import type { useArtboardCommands } from "./useArtboardCommands.js";
import type { useArtboardSelection } from "./useArtboardSelection.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import type { useCanvasPlacement } from "./useCanvasPlacement.js";
import type { useWorkbenchDrawing } from "./useWorkbenchDrawing.js";
import { commentPlacement } from "./useWorkbench.js";
import { Workspace } from "./Workspace.js";
import type { DetachedCommentTarget, WorkbenchEditor, WorkbenchProject, WorkbenchProjectState } from "./workbenchTypes.js";

type WorkspaceProps = ComponentProps<typeof Workspace>;
type CommentLayerProps = ComponentProps<typeof CommentLayer>;
type Drawing = ReturnType<typeof useWorkbenchDrawing>;

interface Props extends WorkbenchProject {
  state: WorkbenchProjectState;
  editor: WorkbenchEditor;
  playMode: boolean;
  approvals: ReturnType<typeof useApprovalsPanel>;
  transitions: ReturnType<typeof useScreenTransitions>;
  annotations: ReturnType<typeof useCanvasAnnotations>;
  annotationTool: AnnotationValue["kind"] | null;
  setAnnotationTool: Dispatch<SetStateAction<AnnotationValue["kind"] | null>>;
  drawing: Drawing;
  inspectorVisible: boolean;
  selection: {
    selectingArtboards: boolean;
    movingArtboards: boolean;
    artboardSelection: ReturnType<typeof useArtboardSelection>;
    canMoveGroup: ReturnType<typeof useArtboardCommands>["group"]["canMove"];
    selectFrame: WorkspaceProps["onSelect"];
    clearSelectionFromBackground: () => void;
    showArtboardProperties: () => void;
    placement: ReturnType<typeof useCanvasPlacement>;
  };
  comments: {
    placingComment: boolean;
    composingComment: boolean;
    discussionsVisible: boolean;
    approvalsVisible: boolean;
    previewedThreadId: string | null;
    commentPool: CommentLayerProps["pool"];
    poolStatus: CommentLayerProps["poolStatus"];
    detachedCommentTarget: DetachedCommentTarget | null;
    setDetachedCommentTarget: Dispatch<SetStateAction<DetachedCommentTarget | null>>;
    threadCardOpen: boolean;
    dismissComment: () => void;
    openDiscussionThread: (thread: Thread) => void;
    commentSubmissions: CommentLayerProps["submissions"];
    commentPopupScope: string;
    draftId: CommentLayerProps["draftId"];
    acknowledgeCommentDraft: () => void;
    artboardName: CommentLayerProps["artboardName"];
    refreshDiscussion: CommentLayerProps["onRefresh"];
    cancelCommentAutoOpen: () => void;
  };
  isBlankArtboard: NonNullable<CommentLayerProps["drawing"]>["isBlankArtboard"];
  workspace: Pick<WorkspaceProps, "openingCameraPending" | "onMode" | "onPreviewContextMenu" |
    "wasRightDragRef" | "fitAllRef" | "onPlayFrame" | "focusRestoreTarget" | "onExportFrame" |
    "exportArtboardId" | "contextsRef" | "onContextReady" | "onUserCameraAction" | "clearSerial" |
    "live" | "markerNodes" | "pinnedFrameIds" | "flyToRequest" | "onFlyToConsumed">;
}

function CameraCanvasAnnotations({
  cameraStore,
  groups,
  enabled,
  controller,
  onBounds,
}: Omit<React.ComponentProps<typeof CanvasAnnotations>, "zoom"> & { cameraStore: CameraStore }) {
  const zoom = useCameraZoom(cameraStore);
  return <CanvasAnnotations groups={groups} zoom={zoom} enabled={enabled} controller={controller} onBounds={onBounds} />;
}

export function WorkbenchCanvas({
  client, project, state, editor, playMode, approvals, transitions, annotations, annotationTool, setAnnotationTool,
  drawing, inspectorVisible, isBlankArtboard, workspace,
  selection: { selectingArtboards, movingArtboards, artboardSelection, canMoveGroup, selectFrame,
    clearSelectionFromBackground, showArtboardProperties, placement },
  comments: { placingComment, composingComment, discussionsVisible, approvalsVisible, previewedThreadId,
    commentPool, poolStatus, detachedCommentTarget, setDetachedCommentTarget, threadCardOpen, dismissComment,
    openDiscussionThread, commentSubmissions, commentPopupScope, draftId,
    acknowledgeCommentDraft, artboardName, refreshDiscussion, cancelCommentAutoOpen },
}: Props) {
  const { pencilMode, pencilEraser, pencilColor, pencilWidth, pencilItems, dispatchDrawing, drawingText,
    openDrawingText, finishDrawingText, pencilTool, pencilComposerOpen, exitPencilMode, closeDrawingComposer, canOpenSavedDrawing, acknowledgeDrawing } = drawing;
  const groupFrames = artboardSelection.frames;
  return <Workspace
    {...workspace}
    scene={editor.scene}
    records={editor.current.frames} observeFrame={editor.current.observeFrame}
    onGrantExpired={editor.current.renew}
    onPresented={editor.current.presentFrame}
    selected={editor.artboard} record={editor.current.record}
    mode={editor.mode}
    placingAnnotation={!playMode && Boolean(annotationTool && editor.selectedPageId && !annotations.busy)}
    hasAnnotationDraft={Boolean(annotations.draft)}
    onPlaceAnnotation={(position) => {
      if (annotations.readOnly || playMode) return;
      const group = editor.scene.groups.find((g) => g.page.id === editor.selectedPageId);
      if (!annotationTool || !group) return;
      void annotations.create(group.page.id, annotationTool, { x: position.x - group.offset.x, y: position.y - group.offset.y })
        .then((saved) => { if (saved) setAnnotationTool(null); });
    }}
    savedDrawingLayer={
      !playMode ? (
        <SavedDrawingOverlays
          scene={editor.scene}
          comments={state.comments}
          pool={commentPool}
          showOpen={placingComment || pencilMode || discussionsVisible}
          activeThreadId={editor.threadId}
          hoveredThreadId={previewedThreadId}
          onSelectThread={openDiscussionThread}
        />
      ) : null
    }
    drawingSurface={
      !playMode && pencilMode ? (
        <PencilDrawingSurface
          active={pencilMode}
          eraser={pencilEraser}
          color={pencilColor}
          width={pencilWidth}
          items={pencilItems}
          dispatch={dispatchDrawing}
          textDraft={drawingText.draft}
          onText={openDrawingText}
          selectedTextId={drawingText.label?.id}
          onSelectText={label => drawingText.select(label?.id ?? null)}
          textEditorRef={drawingText.editorRef}
          finishText={finishDrawingText}
          onFinishText={drawingText.apply}
          tool={pencilTool}
          composerOpen={pencilComposerOpen}
          cameraStore={state.cameraStore}
          scene={editor.scene}
          selectedArtboardId={state.selectedId}
        />
      ) : null
    }
    annotationLayer={(onBounds) => (
      <CameraCanvasAnnotations cameraStore={state.cameraStore} groups={editor.scene.groups}
        enabled={editor.mode === "inspect" && !editor.panMode && !editor.regionMode && !pencilMode}
        controller={annotations} onBounds={onBounds} />
    )}
    settingsOpen={inspectorVisible}
    onSettingsToggle={() => {
      if (playMode) return;
      editor.setPanel("inspect");
      const next = !inspectorVisible;
      if (next) approvals.close();
      editor.setInspectorOpen(next);
    }}
    regionMode={editor.regionMode}
    panMode={editor.panMode}
    cameraStore={state.cameraStore}
    setCamera={state.setCamera}
    selectedNode={editor.node}
    onSelect={selectFrame}
    artboardSelection={{ enabled: selectingArtboards, canDrag: canMoveGroup && (selectingArtboards || movingArtboards),
      ids: artboardSelection.ids, replace: artboardSelection.replace, toggle: artboardSelection.toggle }}
    cloneBusy={placement.busy}
    onCloneFrame={placement.canDuplicate ? (id) => {
      const source = state.topology.artboards.find(({ value }) => value.id === id)?.value;
      if (source) {
        setAnnotationTool(null);
        exitPencilMode();
        if (groupFrames.length > 1 && artboardSelection.ids.has(id)) placement.startCloneGroup(groupFrames);
        else placement.startCloneArtboard(source, "full");
      }
    } : undefined}
    onStartDragFrame={(id, event) => {
      const source = state.topology.artboards.find(({ value }) => value.id === id)?.value;
      if (!source) return;
      const blankHeader = event.currentTarget.matches(".artboard-label") && event.target instanceof Element &&
        !event.target.closest(".frame-title, .artboard-reference-badge");
      if (groupFrames.length > 1 && artboardSelection.ids.has(id) && (selectingArtboards || movingArtboards)) {
        placement.startDragGroup(groupFrames, event, () => blankHeader ? clearSelectionFromBackground() : selectFrame(id));
      } else placement.startDragArtboard(source, event, blankHeader ? clearSelectionFromBackground : selectFrame, !blankHeader);
    }}
    moveArtboards={movingArtboards}
    preparingArtboardId={state.pendingArtboardId}
    showDotGrid={placement.showDotGrid}
    onToggleDotGrid={placement.toggleDotGrid}
    ghostPlacement={placement.ghost}
    dragGuides={placement.dragGuides}
    onPointerCanvasMove={placement.updatePointer}
    onConfirmGhost={(point, bypass) => void placement.confirmGhostPlacement(point, bypass)}
    onClearSelection={clearSelectionFromBackground}
    onPreviewClick={closeDrawingComposer}
    onNode={(node, context) => {
      const pick = context.commentPick;
      if (pick?.state === "pending" && threadCardOpen) {
        dismissComment();
        return false;
      }
      if (pick && pick.state !== "pending" && editor.commentPick?.id !== pick.id) {
        if (detachedCommentTarget?.pick?.id === pick.id && detachedCommentTarget.record.renderId === context.record.renderId) {
          const target = node?.nodeId ? nodeAnchor(project.projectId, context.record.artboardId, node) : detachedCommentTarget.target;
          setDetachedCommentTarget(commentPlacement(target, context));
        }
        return false;
      }
      if (!annotations.clearSelection()) return false;
      artboardSelection.clear();
      setDetachedCommentTarget(null);
      setAnnotationTool(null);
      const selectingFrame = publicSandbox && editor.mode === "inspect" && context.record.artboardId !== state.selectedId;
      if (!editor.selectPreviewNode(selectingFrame ? null : node, context)) return false;
      if (selectingFrame) showArtboardProperties();
      return !selectingFrame;
    }}
    onTree={editor.setNodes}
    onRegion={(rect, context) => {
      if (threadCardOpen) {
        dismissComment();
        return;
      }
      if (!annotations.clearSelection()) return;
      setDetachedCommentTarget(null);
      setAnnotationTool(null);
      editor.chooseRegion(rect, context);
    }}
    selectRequest={editor.selectRequest}
    onDiagnostic={editor.setNotice}
    onScroll={editor.setScroll}
    busy={editor.current.busy}
    error={editor.current.error}
    commentDraftOpen={placingComment && Boolean(editor.target || detachedCommentTarget)}
    approvals={{ ...approvals, pool: commentPool }}
    transitions={transitions}
    commentLayer={(contexts) => (
      <CommentLayer
        client={client}
        project={project}
        visible={!playMode}
        comments={state.comments}
        commentListComplete={state.commentListComplete}
        deletedCommentIds={state.deletedCommentIds}
        pool={commentPool}
        poolStatus={poolStatus}
        submissions={commentSubmissions}
        drawing={pencilMode ? {
          open: pencilComposerOpen,
          items: pencilItems,
          selectedArtboardId: state.selectedId,
          onClose: closeDrawingComposer,
          canOpenSaved: canOpenSavedDrawing,
          onSaved: acknowledgeDrawing,
          isBlankArtboard,
          getRender: id => {
            const frame = editor.current.frames.get(id);
            if (frame?.status !== "ready") return;
            return client.identity?.mode === "server" ? frame.verifiedRecord ?? frame.record : frame.record;
          },
          getCapture: renderId => contexts.get(renderId)?.capture,
        } : undefined}
        popupScope={commentPopupScope}
        panelOpen={inspectorVisible || discussionsVisible || approvalsVisible}
        scene={editor.scene}
        cameraStore={state.cameraStore}
        records={editor.current.frames}
        contexts={contexts}
        record={editor.current.record}
        initialBody={detachedCommentTarget?.body}
        draftObservation={editor.target ? editor.draftObservation : detachedCommentTarget?.record}
        rebindDraft={Boolean(editor.target && editor.draftObservation &&
          (!editor.commentPick || editor.commentPick.state === "resolved"))}
        target={editor.target ?? (editor.mode === "comment" ? detachedCommentTarget?.target ?? null : null)}
        scope={editor.scope}
        onScope={editor.setScope}
        draftId={draftId}
        regionScreenshot={editor.target ? editor.regionScreenshot : detachedCommentTarget?.regionScreenshot}
        pending={editor.inspected.pending || (editor.commentPick ?? detachedCommentTarget?.pick)?.state === "pending"}
        scroll={editor.target ? editor.commentScroll : detachedCommentTarget?.scroll ?? editor.commentScroll}
        threadId={editor.threadId}
        hoveredThreadId={previewedThreadId}
        artboardName={artboardName}
        onThread={(thread) => { setDetachedCommentTarget(null); editor.chooseThread(thread); }}
        onRefresh={refreshDiscussion}
        onClose={dismissComment}
        onRestoreDraft={cancelCommentAutoOpen}
        onDraftSaved={acknowledgeCommentDraft}
        showSavedComments={placingComment}
        showComposer={
          client.can("design_create_comment") &&
          hasProjectPermission(client, "comments.write") &&
          composingComment
        }
      />
    )}
  />;
}
