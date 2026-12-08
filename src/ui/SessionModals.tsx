import { errorMessage, type DesignClient } from "./api.js";
import type { DesignSystemDialogRequest } from "./DesignSystemsCatalog.js";
import type { ProjectAction } from "./entry.types.js";
import type { HomeAccount } from "./external/HomeAccountMenu.js";
import { localized } from "./localizedCopy.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import {
  projectSchema,
  type DesignSystemCatalogItem,
  type OpenProject,
  type ProjectCanvasSummary,
  type WorkingCopy,
} from "./homeModels.js";
import {
  LazyChangeProjectDsDialog,
  LazyDeleteCanvasDialog,
  LazyDesignSystemDialog,
  LazyEditProjectDialog,
  LazyModalSlot,
  LazyProjectDialog,
  LazyRemoveProjectDialog,
} from "./lazyViews.js";
import { publicSandbox } from "./publicSandbox.js";

export interface SystemDialogState {
  request: DesignSystemDialogRequest;
  retryCopy?: WorkingCopy;
  retryRootPath?: string;
}

export function SessionModals({
  home,
  client,
  externalHome,
  designSystems,
  copies,
  action,
  onClearAction,
  onOpenCreatedProject,
  systemDialog,
  onSystemDialog,
  onOpenSystem,
  onRetrySystemProject,
  onSystemConnectionError,
  editingCopy,
  onCloseEditing,
  onSavedMetadata,
  removingCopy,
  onCloseRemoving,
  changingDsCopy,
  onCloseChangingDs,
  deletingCanvas,
  onCloseDeletingCanvas,
  onRefreshHomeCatalog,
}: {
  home: boolean;
  client: DesignClient;
  externalHome?: HomeAccount;
  designSystems: DesignSystemCatalogItem[];
  copies: WorkingCopy[];
  action: ProjectAction | null;
  onClearAction: () => void;
  onOpenCreatedProject: (project: OpenProject) => void;
  systemDialog: SystemDialogState | null;
  onSystemDialog: (state: SystemDialogState | null) => void;
  onOpenSystem: (item: DesignSystemCatalogItem) => void;
  onRetrySystemProject: (copy: WorkingCopy) => void;
  onSystemConnectionError: (message: string) => void;
  editingCopy: WorkingCopy | null;
  onCloseEditing: () => void;
  onSavedMetadata: (copy: WorkingCopy, metadata: { name: string; description?: string | null }) => void;
  removingCopy: WorkingCopy | null;
  onCloseRemoving: () => void;
  changingDsCopy: WorkingCopy | null;
  onCloseChangingDs: () => void;
  deletingCanvas: { copy: WorkingCopy; canvas: ProjectCanvasSummary } | null;
  onCloseDeletingCanvas: () => void;
  onRefreshHomeCatalog: () => Promise<void>;
}) {
  const { t } = useWorkbenchLanguage();
  async function systemConnected(item: DesignSystemCatalogItem, fromGit: boolean) {
    if (fromGit) {
      onOpenSystem(item);
      void onRefreshHomeCatalog();
      return;
    }
    const retryRootPath = systemDialog?.retryRootPath;
    const retryCopy = systemDialog?.retryCopy;
    await onRefreshHomeCatalog();
    if (retryRootPath && client.can("design_open_project")) {
      try {
        onOpenCreatedProject(await client.operation("design_open_project", { rootPath: retryRootPath }, projectSchema));
      } catch (error) {
        onSystemConnectionError(errorMessage(error));
      }
    } else if (retryCopy) onRetrySystemProject(retryCopy);
  }
  if (publicSandbox) return null;
  return (
    <>
      {home && action &&
        client.can(
          action === "clone" ? "design_clone_project" : externalHome ? "design_create_project" : "design_open_project",
        ) && (
          <LazyModalSlot
            title={action === "clone" ? localized("Клонировать проект") : t("newProject")}
            resetKey={`project-action:${action}`}
            onRetry={LazyProjectDialog.reset}
            onClose={onClearAction}
            showLoading={false}
          >
            <LazyProjectDialog.Component
              action={action}
              client={client}
              designSystems={designSystems}
              copies={copies}
              allowGit={externalHome?.admin}
              onOpen={onOpenCreatedProject}
              onMissingDesignSystem={(info, rootPath) =>
                onSystemDialog({
                  request: { mode: "register", systemId: info.systemId, repo: info.repo },
                  retryRootPath: rootPath,
                })
              }
              onClose={onClearAction}
            />
          </LazyModalSlot>
        )}
      {systemDialog && (
        <LazyModalSlot
          resetKey={`ds-dialog:${systemDialog.request.mode}`}
          title={t("designSystem")}
          onClose={() => onSystemDialog(null)}
          onRetry={LazyDesignSystemDialog.reset}
        >
          <LazyDesignSystemDialog.Component
            client={client}
            request={systemDialog.request}
            allowGit={externalHome?.admin}
            onSaved={(item, fromGit) => void systemConnected(item, fromGit)}
            onClose={() => onSystemDialog(null)}
          />
        </LazyModalSlot>
      )}
      {home && editingCopy && (
        <LazyModalSlot
          title={t("editProject")}
          resetKey={`edit:${editingCopy.workingCopyId}`}
          onRetry={LazyEditProjectDialog.reset}
          onClose={onCloseEditing}
        >
          <LazyEditProjectDialog.Component
            client={client}
            copy={editingCopy}
            onSaved={(metadata) => onSavedMetadata(editingCopy, metadata)}
            onClose={onCloseEditing}
          />
        </LazyModalSlot>
      )}
      {home && removingCopy && (
        <LazyModalSlot
          title={t("removeProjectTitle")}
          resetKey={`remove:${removingCopy.workingCopyId}`}
          onRetry={LazyRemoveProjectDialog.reset}
          onClose={onCloseRemoving}
        >
          <LazyRemoveProjectDialog.Component
            client={client}
            copy={removingCopy}
            onRemoved={onRefreshHomeCatalog}
            onClose={onCloseRemoving}
          />
        </LazyModalSlot>
      )}
      {home && changingDsCopy && (
        <LazyModalSlot
          title={t("changeProjectDsTitle")}
          resetKey={`ds:${changingDsCopy.workingCopyId}`}
          onRetry={LazyChangeProjectDsDialog.reset}
          onClose={onCloseChangingDs}
        >
          <LazyChangeProjectDsDialog.Component
            client={client}
            copy={changingDsCopy}
            designSystems={designSystems}
            onSaved={onRefreshHomeCatalog}
            onClose={onCloseChangingDs}
          />
        </LazyModalSlot>
      )}
      {home && deletingCanvas && (
        <LazyModalSlot
          title={t("removeCanvasConfirm")}
          resetKey={`del-canvas:${deletingCanvas.copy.workingCopyId}:${deletingCanvas.canvas.id}`}
          onRetry={LazyDeleteCanvasDialog.reset}
          onClose={onCloseDeletingCanvas}
        >
          <LazyDeleteCanvasDialog.Component
            client={client}
            copy={deletingCanvas.copy}
            canvas={deletingCanvas.canvas}
            onDeleted={onRefreshHomeCatalog}
            onClose={onCloseDeletingCanvas}
          />
        </LazyModalSlot>
      )}
    </>
  );
}
