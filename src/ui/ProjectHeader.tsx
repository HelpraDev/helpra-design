import { Button as UiButton } from "@helpra/ui/primitives";
import { publicSandbox } from "./publicSandbox.js";
import { HeaderGitHubLink, HeaderPreferences } from "./HeaderControls.js";
import { localized } from "./localizedCopy.js";
import { Suspense, useEffect, useId, useRef, useState, type MouseEventHandler } from "react";
import type { Artboard } from "../contracts/project.js";
import { Brand } from "./Brand.js";
import { Button, Icon } from "./primitives.js";
import type { OpenProject, Topology } from "./models.js";
import { usePopover } from "./usePopover.js";
import type { DesignClient } from "./api.js";
import { ApprovalStatusGlyph } from "./approvals/ApprovalStatusGlyph.js";
import { ExportMenu } from "./ExportMenu.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { InlineNameInput } from "./InlineNameInput.js";
import { navigateExternal } from "./external/navigation.js";
import { IdeStatusControl } from "./IdeStatusControl.js";
import { createDisabledLazy, createRetryableLazy, LazyErrorBoundary } from "./lazyViews.js";
import { hasProjectPermission } from "./external/useProjectAccess.js";
import { CommentPoolSegment } from "./CommentPoolControls.js";
import type { CommentPool } from "./useCommentPool.js";
import { GitInitialPublish } from "./GitInitialPublish.js";

const LazyProjectGitStatus = publicSandbox
  ? createDisabledLazy<typeof import("./external/GitSyncStatus.js").ProjectGitStatus>()
  : createRetryableLazy(() => import("./external/GitSyncStatus.js").then((m) => ({ default: m.ProjectGitStatus })));

interface Props {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  selectedCanvasId: string;
  selectedPageId: string;
  artboard?: Artboard;
  playMode?: boolean;
  onBackgroundClick: () => void;
  onCanvasSelect: (id: string) => void;
  onComments: () => void;
  onCommentsContextMenu: MouseEventHandler<HTMLDivElement>;
  onCommentPlace: () => void;
  commentMode: boolean;
  commentsOpen: boolean;
  commentPool?: CommentPool;
  onShowCommentPool: () => void;
  approvalsOpen?: boolean;
  pendingApprovalsCount?: number;
  onApprovals?: () => void;
  onProjects: () => void;
  onOpenSystem: (systemId: string) => void;
  onRename: (name: string, expectedRevision: string) => Promise<void>;
}
export function ProjectHeader(props: Props) {
  const { project, topology, selectedCanvasId, playMode = false } = props;
  const { language, t } = useWorkbenchLanguage();
  const homeLabel = publicSandbox ? (language === "en" ? "Home" : "Главная") : t("allProjects");
  const bridge = props.client.host?.bridge;
  useEffect(() => {
    bridge?.titleChanged?.({ title: project.manifest.name, subtitle: props.artboard?.name, workingCopyId: project.workingCopyId });
  }, [bridge, project.manifest.name, project.workingCopyId, props.artboard?.name]);
  useEffect(() => {
    bridge?.selectionChanged?.({
      canvasId: selectedCanvasId, pageId: props.selectedPageId || undefined,
      artboardIds: props.artboard ? [props.artboard.id] : [], isReference: Boolean(props.artboard?.reference?.enabled),
    });
  }, [bridge, selectedCanvasId, props.selectedPageId, props.artboard]);
  const canComment = props.client.can("design_create_comment") && hasProjectPermission(props.client, "comments.write");
  const access = props.client.projectAccess;
  const pendingApprovals = props.pendingApprovalsCount ?? 0;
  const commentReasonId = useId();
  const menu = usePopover();
  const canRename = !playMode && props.client.can("design_update_project");
  const [edit, setEdit] = useState<{ name: string; revision: string }>();
  const [saving, setSaving] = useState(false);
  const restoreNameFocus = useRef(false);
  function finishRename(name?: string, restoreFocus = false) {
    restoreNameFocus.current = restoreFocus;
    setEdit(undefined);
    if (!name || !edit) return;
    setSaving(true);
    void props.onRename(name, edit.revision).finally(() => setSaving(false));
  }
  const canvases = topology.canvases.toSorted((a, b) => a.value.order - b.value.order);
  const act = (action: () => void) => () => {
    menu.close();
    action();
  };
  return (
    <header
      className="app-header"
      data-page-header=""
      data-header-line="always"
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onBackgroundClick();
      }}
    >
      <UiButton variant="ghost" size="sm"
        className="brand-home brand-link"
        aria-label={homeLabel}
        data-tooltip={publicSandbox ? homeLabel : undefined}
        onClick={props.onProjects}
      >
        <Brand compact />
      </UiButton>
      <div className="project-switch header-split-control">
        {edit && canRename ? (
          <InlineNameInput name={edit.name} label={t("projectNameLabel")} maxLength={120} onFinish={finishRename} />
        ) : canRename ? (
          <UiButton variant="ghost" size="sm"
            type="button"
            className="project-name-button"
            data-tooltip={t("renameProject")}
            aria-disabled={saving || undefined}
            ref={button => {
              if (button && restoreNameFocus.current) {
                button.focus({ preventScroll: true });
                restoreNameFocus.current = false;
              }
            }}
            onClick={() => {
              if (!saving) setEdit({ name: project.manifest.name, revision: project.contentRevision });
            }}
          >
            <strong>{project.manifest.name}</strong>
          </UiButton>
        ) : (
          <span className="project-name-label">
            <strong>{project.manifest.name}</strong>
            {props.client.identity?.mode === "server" && (
              <small className="muted" data-tooltip={t("readOnlyServer")}>{t("readOnlyShort")}</small>
            )}
          </span>
        )}
        <Button
          {...menu.trigger}
          variant="ghost"
          className="project-menu-toggle header-split-arrow"
          aria-label={t("projectMenu")}
          data-tooltip={t("projectMenu")}
        >
          <span className="chooser-chevron"><Icon name="arrow" size={10} /></span>
        </Button>
        <div
          {...menu.panel}
          className="popover-panel project-menu"
          aria-label={t("projectMenu")}
        >
          {canvases.map(({ value: canvas }) => (
            <Button
              key={canvas.id}
              variant="ghost"
              icon="layers"
              aria-current={selectedCanvasId === canvas.id ? "page" : undefined}
              className={selectedCanvasId === canvas.id ? "tool-active" : ""}
              onClick={act(() => props.onCanvasSelect(canvas.id))}
            >
              {canvas.name}
            </Button>
          ))}
          {canvases.length > 0 && <hr />}
          {project.manifest.designSystemRef && props.client.can("design_browse_design_system") && (
            <Button variant="ghost" icon="component" onClick={act(() => {
              const systemId = project.manifest.designSystemRef?.systemId;
              if (systemId) props.onOpenSystem(systemId);
            })}>{t("designSystem")}</Button>
          )}
          <Button variant="ghost" icon="arrowLeft" onClick={act(props.onProjects)}>
            {homeLabel}
          </Button>
          {props.client.identity?.mode === "external" && (
            <Button variant="ghost" onClick={act(() => navigateExternal("/settings/profile"))}>
              {localized("Настройки аккаунта")}
            </Button>
          )}
        </div>
      </div>
      <span className="spacer" />
      <div className="header-actions">
        {!publicSandbox && !playMode && props.client.identity?.mode === "local" &&
          <GitInitialPublish key={project.workingCopyId} client={props.client} kind="project" id={project.workingCopyId} />}
        {!publicSandbox && !playMode && props.client.identity?.mode === "external" && access?.permissions.includes("canvas.edit") && (
          <LazyErrorBoundary onRetry={LazyProjectGitStatus.reset} fallback={() => null}>
            <Suspense fallback={null}>
              <LazyProjectGitStatus.Component client={props.client} projectKey={access.projectKey} admin={access.role === "Admin"} refresh={project.contentRevision} />
            </Suspense>
          </LazyErrorBoundary>
        )}
        {!publicSandbox && !playMode && canComment && (props.client.identity?.mode === "local" || props.client.identity?.mode === "external") &&
          <IdeStatusControl client={props.client} workingCopyId={project.workingCopyId} />}
        {props.onApprovals && !playMode && (
          <Button
            variant="ghost"
            aria-label={t("forApproval")}
            aria-description={pendingApprovals > 0 ? localized("Макетов в очереди: %1", pendingApprovals) : undefined}
            aria-expanded={props.approvalsOpen}
            aria-pressed={props.approvalsOpen}
            className="header-approvals-btn"
            data-tooltip={t("forApproval")}
            onClick={props.onApprovals}
          >
            {pendingApprovals > 0 ? <ApprovalStatusGlyph status="pending_approval" size={15} /> : <Icon name="check" size={15} />}
            <span>{t("forApproval")}</span>
            {pendingApprovals > 0 && <span className="header-approvals-count" data-testid="header-approvals-count" aria-hidden="true">{pendingApprovals}</span>}
          </Button>
        )}
        {!playMode && (props.client.identity?.mode !== "external" || props.client.can("design_list_comments")) && (
          <div
            className="header-comment-control header-split-control"
            data-local-context-menu=""
            onContextMenu={props.onCommentsContextMenu}
          >
            <Button
              variant="ghost"
              icon="comment"
              aria-label={t("leaveComment")}
              data-tooltip={t("leaveComment")}
              aria-disabled={!canComment || undefined}
              aria-describedby={canComment ? undefined : commentReasonId}
              aria-pressed={props.commentMode}
              data-comment-tool=""
              className={props.commentMode ? "tool-active" : ""}
              onClick={canComment ? props.onCommentPlace : undefined}
            />
            {!canComment && (
              <span id={commentReasonId} className="comment-sr-only">
                {localized("Создание комментариев недоступно с текущими правами.")}</span>
            )}
            {props.commentPool && <CommentPoolSegment pool={props.commentPool} onShow={props.onShowCommentPool} />}
            <Button
              variant="ghost"
              className="comment-list-toggle header-split-arrow"
              aria-label={t("allComments")}
              aria-expanded={props.commentsOpen}
              data-tooltip={t("allComments")}
              onClick={props.onComments}
            >
              <span className="disclosure-chevron">
                <Icon name="arrow" size={10} />
              </span>
            </Button>
          </div>
        )}
        {publicSandbox ? <><HeaderPreferences /><HeaderGitHubLink /></> : !playMode && (
          <ExportMenu
            client={props.client}
            project={project}
            pageId={props.selectedPageId}
            artboard={props.artboard}
          />
        )}
      </div>
    </header>
  );
}
