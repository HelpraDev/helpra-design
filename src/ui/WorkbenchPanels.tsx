import type { ComponentProps } from "react";
import { ApprovalsPanel } from "./approvals/ApprovalsPanel.js";
import type { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import type { useReviewPanelView } from "./approvals/reviewPanelView.js";
import { CanvasPanel } from "./CanvasPanel.js";
import { DiscussionsPanel } from "./DiscussionsPanel.js";
import { FrameExportPopover } from "./FrameExportPopover.js";
import { MinimalInspector } from "./MinimalInspector.js";
import type { useScreenTransitions } from "./transitions/useScreenTransitions.js";
import type { useArtboardCommands } from "./useArtboardCommands.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import type { WorkbenchEditor, WorkbenchProject, WorkbenchProjectState } from "./workbenchTypes.js";

type Review = ReturnType<typeof useReviewPanelView>;
type Discussion = ComponentProps<typeof DiscussionsPanel>;
type FrameExport = ComponentProps<typeof FrameExportPopover>;

interface Props extends WorkbenchProject {
  state: WorkbenchProjectState;
  editor: WorkbenchEditor;
  annotations: ReturnType<typeof useCanvasAnnotations>;
  transitions: ReturnType<typeof useScreenTransitions>;
  moveArtboard: ReturnType<typeof useArtboardCommands>["move"];
  liveStyles: ComponentProps<typeof MinimalInspector>["liveStyles"];
  playMode: boolean;
  inspectorVisible: boolean;
  discussionsVisible: boolean;
  approvalsVisible: boolean;
  commentPool: Discussion["pool"];
  poolOnly: boolean;
  artboardName: Discussion["artboardName"];
  openDiscussionThread: Discussion["onOpenThread"];
  setHoveredThreadId: NonNullable<Discussion["onThreadHover"]>;
  refreshDiscussion: Discussion["onRefresh"];
  closeDiscussions: Discussion["onClose"];
  approvals: ReturnType<typeof useApprovalsPanel>;
  displayedReview: Review["displayedView"];
  onReviewView: Review["setView"];
  frameExportMenu: Pick<FrameExport, "artboardId" | "trigger"> | null;
  closeFrameExport: FrameExport["onClose"];
}

export function WorkbenchPanels({
  client, project, state, editor, annotations, transitions, moveArtboard, liveStyles, playMode, inspectorVisible,
  discussionsVisible, approvalsVisible, commentPool, poolOnly, artboardName, openDiscussionThread, setHoveredThreadId,
  refreshDiscussion, closeDiscussions, approvals, displayedReview, onReviewView, frameExportMenu, closeFrameExport,
}: Props) {
  return <>
    <CanvasPanel open={inspectorVisible} focusTarget=".zoom-properties-toggle">
      <MinimalInspector
        client={client}
        state={state}
        onMoveArtboard={moveArtboard}
        editor={editor}
        annotations={annotations}
        transitions={transitions}
        liveStyles={liveStyles}
      />
    </CanvasPanel>
    <CanvasPanel open={discussionsVisible} focusTarget=".comment-list-toggle">
      <DiscussionsPanel
        client={client}
        project={project}
        comments={state.comments}
        pool={commentPool}
        poolOnly={poolOnly}
        threadId={editor.threadId}
        artboardName={artboardName}
        onOpenThread={openDiscussionThread}
        onThreadHover={setHoveredThreadId}
        onRefresh={refreshDiscussion}
        onDeletedThread={(deletedId) => {
          if (editor.threadId === deletedId) editor.closeComment();
        }}
        onMore={state.loadMoreComments}
        onClose={closeDiscussions}
      />
    </CanvasPanel>
    <CanvasPanel open={approvalsVisible} focusTarget=".header-approvals-btn">
      <ApprovalsPanel
        active={approvalsVisible}
        pool={commentPool}
        client={client}
        workingCopyId={project.workingCopyId}
        sections={approvals.sections}
        selectedId={state.selectedId}
        canEdit={approvals.canEdit}
        busy={approvals.busy}
        error={approvals.error}
        errorFor={approvals.errorFor}
        onClearError={approvals.clearError}
        onFocusArtboard={approvals.focusArtboard}
        onSetStatus={approvals.setStatus}
        onSaveNote={approvals.saveNoteWithDelivery}
        onDeliveryComplete={approvals.completeApprovalDelivery}
        inlineDraftOpen={approvals.inlineDraftOpen}
        workflow={approvals.workflow.enabled ? {
          client, workingCopyId: project.workingCopyId, projectName: project.manifest.name, topology: state.topology,
          statuses: approvals.statuses, error: approvals.workflow.error, reload: approvals.workflow.reload, changes: state.workflowChanges,
          view: displayedReview, onView: onReviewView, enqueueMutation: state.enqueueMutation, onRestored: state.refresh,
          canManageQueue: approvals.canManageQueue, onSetBatchStatus: approvals.setBatchStatus,
        } : undefined}
        onClose={approvals.close}
      />
    </CanvasPanel>
    {!playMode && frameExportMenu && (
      <FrameExportPopover
        key={frameExportMenu.artboardId}
        client={client}
        project={project}
        artboardId={frameExportMenu.artboardId}
        trigger={frameExportMenu.trigger}
        onClose={closeFrameExport}
      />
    )}
  </>;
}
