import type { ComponentProps, Dispatch, ReactNode, SetStateAction } from "react";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import type { useReviewPanelView } from "./approvals/reviewPanelView.js";
import { CanvasNavPanel } from "./CanvasNavPanel.js";
import { CanvasTaskComposer } from "./CanvasTaskComposer.js";
import { GroupDeletionNotice } from "./GroupDeletionNotice.js";
import { localized } from "./localizedCopy.js";
import { Button } from "./primitives.js";
import { ProjectHeader } from "./ProjectHeader.js";
import { publicSandbox } from "./publicSandbox.js";
import { Toast } from "./Toaster.js";
import type { useArtboardCommands } from "./useArtboardCommands.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import type { useCanvasPlacement } from "./useCanvasPlacement.js";
import type { useWorkbenchContextMenus } from "./useWorkbenchContextMenus.js";
import type { WorkbenchEditor, WorkbenchProject, WorkbenchProjectState } from "./workbenchTypes.js";

type Header = ComponentProps<typeof ProjectHeader>;
type NavPanel = ComponentProps<typeof CanvasNavPanel>;

interface Props extends WorkbenchProject {
  state: WorkbenchProjectState;
  editor: WorkbenchEditor;
  playMode: boolean;
  approvals: ReturnType<typeof useApprovalsPanel>;
  commands: ReturnType<typeof useArtboardCommands>;
  placement: ReturnType<typeof useCanvasPlacement>;
  annotations: Pick<ReturnType<typeof useCanvasAnnotations>, "clearSelection">;
  groupTask: Pick<ReturnType<typeof useWorkbenchContextMenus>, "groupSend" | "closeGroupSend">;
  navigation: {
    onProjects: Header["onProjects"];
    onOpenSystem: Header["onOpenSystem"];
    onReviewView: ReturnType<typeof useReviewPanelView>["setView"];
    focusArtboard: (artboardId: string) => boolean;
    shouldOpenArtboardProperties: (artboardId: string) => boolean;
    showArtboardProperties: () => void;
    handlePlayFrame: NavPanel["onPlayArtboard"];
    refreshProject: NavPanel["onRefresh"];
    clearSelectionFromBackground: () => void;
    setAnnotationTool: Dispatch<SetStateAction<AnnotationValue["kind"] | null>>;
    exitPencilMode: () => void;
  };
  discussion: {
    placingComment: boolean;
    discussionsVisible: boolean;
    approvalsVisible: boolean;
    poolOnly: boolean;
    poolFilterKey: string;
    commentPool: Header["commentPool"];
    setCommentPoolFilter: (key: string) => void;
    toggleCommentPlacement: () => void;
    onCommentsContextMenu: Header["onCommentsContextMenu"];
    closeDiscussions: () => void;
    clearDetachedCommentTarget: () => void;
    cancelCommentAutoOpen: () => void;
  };
  children: ReactNode;
}

export function WorkbenchChrome({
  client, project, state, editor, playMode, approvals, commands, placement, annotations, groupTask, children,
  navigation: { onProjects, onOpenSystem, onReviewView, focusArtboard, shouldOpenArtboardProperties,
    showArtboardProperties, handlePlayFrame, refreshProject, clearSelectionFromBackground, setAnnotationTool, exitPencilMode },
  discussion: { placingComment, discussionsVisible, approvalsVisible, poolOnly, poolFilterKey, commentPool,
    setCommentPoolFilter, toggleCommentPlacement, onCommentsContextMenu, closeDiscussions, clearDetachedCommentTarget,
    cancelCommentAutoOpen },
}: Props) {
  return <>
    <ProjectHeader
      client={client}
      project={project}
      topology={state.topology}
      selectedCanvasId={state.selectedCanvasId}
      selectedPageId={editor.selectedPageId}
      artboard={editor.artboard}
      playMode={playMode}
      onRename={(name, expectedRevision) => state.rename({ kind: "project", name, expectedRevision })}
      onBackgroundClick={clearSelectionFromBackground}
      onCanvasSelect={(id) => {
        exitPencilMode();
        clearDetachedCommentTarget();
        editor.selectCanvas(id, approvals.displayItems);
      }}
      commentMode={placingComment}
      commentsOpen={discussionsVisible}
      commentPool={commentPool}
      onShowCommentPool={() => {
        setCommentPoolFilter(poolFilterKey);
        approvals.close();
        editor.setPanel("comments");
        editor.setInspectorOpen(true);
      }}
      approvalsOpen={approvalsVisible}
      pendingApprovalsCount={approvals.sections.counts.pending_approval}
      onApprovals={approvals.toggle}
      onCommentPlace={toggleCommentPlacement}
      onOpenSystem={onOpenSystem}
      onProjects={() => { cancelCommentAutoOpen(); onReviewView("closed"); onProjects(); }}
      onCommentsContextMenu={onCommentsContextMenu}
      onComments={() => {
        if (playMode) return;
        editor.setPanel("comments");
        if (discussionsVisible && !poolOnly) closeDiscussions();
        else {
          setCommentPoolFilter("");
          approvals.close();
          editor.setInspectorOpen(true);
        }
      }}
    />
    <main className="editor-center" tabIndex={-1} data-editor-route-focus="" aria-busy={commands.busy}>
      <Toast elevation="lift" open={Boolean(editor.projectError)} tone="error" className="global-error">
        <span className="toast-message">{editor.projectError}</span>
        <div className="toast-actions">
          <Button variant="ghost" onClick={() => void refreshProject()}>
            {localized("Повторить")}
          </Button>
        </div>
      </Toast>
      <GroupDeletionNotice commands={commands} />
      {!publicSandbox && groupTask.groupSend && !playMode && <CanvasTaskComposer client={client} project={project} draft={groupTask.groupSend}
        onClose={groupTask.closeGroupSend} onNotice={editor.setNotice} />}
      <Toast elevation="lift" open={Boolean(editor.notice)} className="global-notice">
        <span className="toast-message">{editor.notice}</span>
        <div className="toast-actions">
          <Button
            variant="ghost"
            icon="close"
            aria-label={localized("Скрыть сообщение")}
            onClick={() => editor.setNotice("")}
          />
        </div>
      </Toast>
      <CanvasNavPanel
        client={client}
        project={project}
        topology={state.topology}
        approvals={approvals}
        canvasId={state.selectedCanvasId}
        pageId={editor.selectedPageId}
        selectedArtboardId={state.selectedId}
        open={!playMode && editor.sidebarOpen}
        hidden={playMode}
        onToggle={editor.setSidebarOpen}
        onCanvas={(id) => {
          if (!annotations.clearSelection()) return;
          setAnnotationTool(null);
          clearDetachedCommentTarget();
          exitPencilMode();
          editor.selectCanvas(id, approvals.displayItems);
        }}
        onPage={(id) => {
          if (!annotations.clearSelection()) return;
          setAnnotationTool(null);
          clearDetachedCommentTarget();
          exitPencilMode();
          editor.selectPage(id, approvals.displayItems);
        }}
        onSelectArtboard={(id) => {
          if (focusArtboard(id) && shouldOpenArtboardProperties(id)) showArtboardProperties();
        }}
        onPlayArtboard={handlePlayFrame}
        canPasteArtboard={() => placement.canDuplicate && placement.hasClipboard()}
        onPasteArtboard={pageId => void placement.pasteArtboard(undefined, pageId)}
        onRenameArtboard={client.can("design_set_artboard_appearance")
          ? (board, name) => state.editArtboardProperties(board, { appearance: { name } }) : undefined}
        onDeleteArtboard={commands.canDelete ? commands.remove : undefined}
        deleteBusy={commands.busy}
        onRenameCanvas={(canvasId, name, expectedRevision) => state.rename({ kind: "canvas", canvasId, name, expectedRevision })}
        onRefresh={refreshProject}
        onNotice={editor.setNotice}
      />
      {children}
    </main>
  </>;
}
