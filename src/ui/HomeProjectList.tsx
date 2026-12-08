import { browserUuid } from '../shared/browser-uuid.js';
import { gitLibraryEventSchema } from '../contracts/external-editor-events.js';
import { GitAutoSyncStatus } from './GitAutoSyncStatus.js';
import { Button as UiButton } from "@helpra/ui/primitives";
import { ProjectReveal } from "./home-motion.js";
import { useEffect, useState } from "react";
import { DesignClient, errorMessage } from "./api.js";
import {
  summaryContextSchema,
  projectComponentDirsResultSchema,
  type DesignSystemCatalogItem,
  type ProjectCanvasSummary,
  type WorkingCopy,
} from "./homeModels.js";
import { Badge, Button, Icon } from "./primitives.js";
import { useContextMenuResolver, type ContextMenuItem } from "./ContextMenu.js";
import { AddComponentFolderDialog, HomeProjectDetails, type ComponentDirsResult } from "./HomeProjectDetails.js";
import { publicationSummary } from "./publicationPresentation.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import type { OperationName } from "../contracts/operations.js";
import type { ComponentDirectoryEntry } from "../contracts/project-component-dirs.js";
import { navigateEditor } from "./external/navigation.js";
import { accountHref } from "./external/AccountLink.js";
import { publicSandbox } from "./publicSandbox.js";
import { sandboxProjectKey, workingCopyId as sandboxCopyId } from "../sandbox/project.js";
import { ProjectMemberCount } from "./ProjectMemberCount.js";
import { ProjectInfoDialog } from "./ProjectInfoDialog.js";

export function HomeProjectList({
  client,
  copies,
  expandedId,
  onExpanded,
  projectNames,
  designSystems,
  now,
  onOpenProject,
  onOpenCanvas,
  onOpenDesignSystem,
  onEditProject,
  onRemoveProject,
  onChangeProjectDs,
  onDeleteCanvas,
  onRefreshProjects,
}: {
  client: DesignClient;
  copies: WorkingCopy[];
  expandedId: string | null;
  onExpanded: (workingCopyId: string | null) => void;
  projectNames: Partial<Record<string, string>>;
  designSystems: DesignSystemCatalogItem[];
  now: number;
  onOpenProject: (copy: WorkingCopy) => void;
  onOpenCanvas: (copy: WorkingCopy, canvasId: string) => void;
  onOpenDesignSystem: (system: DesignSystemCatalogItem) => void;
  onEditProject: (copy: WorkingCopy) => void;
  onRemoveProject: (copy: WorkingCopy) => void;
  onChangeProjectDs: (copy: WorkingCopy) => void;
  onDeleteCanvas: (copy: WorkingCopy, canvas: ProjectCanvasSummary) => void;
  onRefreshProjects?: () => Promise<void>;
}) {
  const { t } = useWorkbenchLanguage();
  const [dirsByCopy, setDirsByCopy] = useState<Record<string, ComponentDirsResult>>({});
  const [addingDirCopy, setAddingDirCopy] = useState<WorkingCopy | null>(null);
  const [dirBusyKey, setDirBusyKey] = useState<string | null>(null);
  const [dirError, setDirError] = useState("");
  const [infoId, setInfoId] = useState<string>();
  const isServer = client.identity?.mode === "server";
  const external = client.identity?.mode === "external";
  const can = (copy: WorkingCopy, operation: OperationName) =>
    external ? copy.capabilities?.operations.includes(operation) ?? false : client.can(operation);
  const removeOperation = external ? "design_archive_project" : "design_remove_project";
  const removeLabel = external ? t("archiveProject") : t("removeFromCatalog");
  const canDeleteCanvas = (copy: WorkingCopy) =>
    !isServer && can(copy, "design_mutate_topology") && (copy.canvases?.length ?? 0) > 1;

  const expandedCopy = copies.find(copy => copy.workingCopyId === expandedId);
  const expandedSystem = expandedCopy?.designSystemRef?.systemId;
  const watchesLibrary = expandedCopy?.componentDirs?.some(entry => typeof entry !== "string") ||
    (expandedId ? dirsByCopy[expandedId]?.componentDirs.some(entry => typeof entry !== "string") : false);
  useEffect(() => {
    if (!expandedId || !expandedSystem || !watchesLibrary || isServer || publicSandbox) return;
    let active = true;
    let request = 0;
    const stop = client.watch(undefined, event => {
      const library = gitLibraryEventSchema.safeParse(event);
      if (!library.success || library.data.systemId !== expandedSystem) return;
      const current = ++request;
      void client.operation("design_list_project_component_dirs", { workingCopyId: expandedId }, projectComponentDirsResultSchema)
        .then(result => {
          if (active && current === request) setDirsByCopy(previous => ({ ...previous, [expandedId]: result }));
        }, () => undefined);
    }, () => undefined);
    return () => { active = false; stop(); };
  }, [client, expandedId, expandedSystem, isServer, watchesLibrary]);

  const duplicateProjectIds = new Set(
    copies
      .map((entry) => entry.projectId)
      .filter((id, index, list) => list.indexOf(id) !== index),
  );
  const systemsById = new Map(designSystems.map((item) => [item.systemId, item]));

  async function removeComponentDir(copy: WorkingCopy, entry: ComponentDirectoryEntry) {
    if (isServer || !can(copy, "design_manage_project_component_dirs")) return;
    const key = `${copy.workingCopyId}:${typeof entry === "string" ? entry : entry.sourceId}`;
    setDirBusyKey(key);
    setDirError("");
    try {
      const ctx = await client.operation(
        "design_get_context",
        { workingCopyId: copy.workingCopyId, detail: "summary" },
        summaryContextSchema,
      );
      const result = await client.operation(
        "design_manage_project_component_dirs",
        {
          workingCopyId: copy.workingCopyId,
          expectedRevision: ctx.contentRevision,
          operationId: `cdir-rm-${browserUuid()}`,
          action: "remove",
          ...(typeof entry === "string" ? { relativePath: entry } : { sourceId: entry.sourceId }),
        },
        projectComponentDirsResultSchema,
      );
      setDirsByCopy((curr) => ({ ...curr, [copy.workingCopyId]: result }));
      await onRefreshProjects?.();
    } catch (reason) {
      setDirError(errorMessage(reason));
    } finally {
      setDirBusyKey(null);
    }
  }

  useContextMenuResolver(20, (_event, rawTarget) => {
    const target = rawTarget instanceof Element ? rawTarget : null;
    if (!target) return null;
    const systemId = target.closest<HTMLElement>("[data-linked-system-id]")?.dataset.linkedSystemId;
    const system = systemId && systemsById.get(systemId);
    if (system) return [{
      id: "home-open-linked-system",
      label: t("open"),
      icon: "book",
      disabled: !system.available,
      onSelect: () => onOpenDesignSystem(system),
    }];
    const canvasRow = target.closest<HTMLElement>("[data-home-canvas-id]");
    if (canvasRow) {
      const workingCopyId = canvasRow.dataset.workingCopyId;
      const canvasId = canvasRow.dataset.homeCanvasId;
      const copy = copies.find((entry) => entry.workingCopyId === workingCopyId);
      const canvas = copy?.canvases?.find((entry) => entry.id === canvasId);
      if (!copy || !canvas) return null;
      const items: ContextMenuItem[] = [
        {
          id: "home-open-canvas",
          label: t("open"),
          icon: "panelsTopLeft",
          onSelect: () => onOpenCanvas(copy, canvas.id),
        },
      ];
      if (canDeleteCanvas(copy)) {
        items.push({ kind: "separator", id: "home-canvas-sep" });
        items.push({
          id: "home-delete-canvas",
          label: t("deleteLabel"),
          icon: "trash",
          danger: true,
          onSelect: () => onDeleteCanvas(copy, canvas),
        });
      }
      return items;
    }

    const projectEl = target.closest<HTMLElement>("[data-working-copy-id]");
    if (projectEl) {
      const copy = copies.find((entry) => entry.workingCopyId === projectEl.dataset.workingCopyId);
      if (!copy) return null;
      const items: ContextMenuItem[] = [
        {
          id: "home-open-project",
          label: t("open"),
          icon: "layers",
          onSelect: () => onOpenProject(copy),
        },
        {
          id: "home-project-info",
          label: t("aboutProject"),
          icon: "info",
          onSelect: () => setInfoId(copy.workingCopyId),
        },
      ];
      if (can(copy, "design_update_project")) {
        items.push({
          id: "home-edit-project",
          label: t("rename"),
          icon: "pencil",
          onSelect: () => onEditProject(copy),
        });
      }
      if (can(copy, "design_set_project_design_system")) {
        items.push({
          id: "home-ds-project",
          label: t("designSystem"),
          icon: "component",
          onSelect: () => onChangeProjectDs(copy),
        });
      }
      if (can(copy, removeOperation)) {
        items.push({ kind: "separator", id: "home-proj-sep" });
        items.push({
          id: "home-remove-project",
          label: removeLabel,
          icon: "trash",
          danger: true,
          onSelect: () => onRemoveProject(copy),
        });
      }
      return items;
    }
    return null;
  });

  if (!copies.length) {
    return (
      <div className="home-empty-list">
        <p className="muted">
          {isServer ? t("noPublishedProjects") : t("noProjectsYet")}
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="project-accordion-list">
        {copies.map((copy) => {
          const canEdit = can(copy, "design_update_project");
          const canRemove = can(copy, removeOperation);
          const title = copy.name ?? projectNames[copy.workingCopyId] ?? copy.projectId;
          const expanded = expandedId === copy.workingCopyId;
          const detailsId = `project-details-${copy.workingCopyId}`;
          const dirs = dirsByCopy[copy.workingCopyId];
          const componentDirs = dirs?.componentDirs ?? copy.componentDirs ?? [];
          const sharedPackageDirs = dirs?.projectComponentDirs?.filter(dir => dir.kind === "shared_package") ?? copy.sharedPackageDirs ?? [];
          const pending = copy.pendingApprovalCount ?? 0;
          const systemId = copy.designSystemRef?.systemId ?? "";
          const linkedSystem = systemId ? systemsById.get(systemId) : undefined;
          const projectKey = publicSandbox && copy.workingCopyId === sandboxCopyId ? sandboxProjectKey
            : external && copy.capabilities?.role === "Admin" ? copy.capabilities.projectKey : undefined;

          return (
            <div
              key={copy.workingCopyId}
              className={`project-accordion-item ${expanded ? "expanded" : ""}`}
              data-working-copy-id={copy.workingCopyId}
            >
              <div className="project-row-bar">
                <UiButton variant="ghost" size="sm"
                  type="button"
                  className="project-row-main"
                  data-tooltip={copy.description || undefined}
                  onClick={() => onOpenProject(copy)}
                >
                  <span className="project-icon-box" aria-hidden="true">
                    <Icon name="layers" size={22} />
                  </span>
                  <span className="project-row-info">
                    <span className="project-row-name">{title}</span>
                    {isServer && (
                      <small className="project-row-date">{publicationSummary(copy.publication, undefined, now)}</small>
                    )}
                  </span>
                </UiButton>

                <span className="project-row-actions">
                    <Button variant="ghost" icon="info" className="project-row-tool" aria-haspopup="dialog"
                      aria-label={`${t("projectInformation")}: ${title}`} data-tooltip={t("projectInformation")}
                      onClick={() => setInfoId(copy.workingCopyId)} />
                    {canEdit && (
                      <Button
                        variant="ghost"
                        icon="pencil"
                        className="project-row-tool"
                        aria-label={`${t("editProject")}: ${title}`}
                        data-tooltip={t("editProject")}
                        onClick={(event) => {
                          event.stopPropagation();
                          onEditProject(copy);
                        }}
                      />
                    )}
                    {canRemove && (
                      <Button
                        variant="ghost"
                        icon="trash"
                        className="project-row-tool project-tool-delete"
                        aria-label={`${removeLabel}: ${title}`}
                        data-tooltip={removeLabel}
                        onClick={(event) => {
                          event.stopPropagation();
                          onRemoveProject(copy);
                        }}
                      />
                    )}
                </span>

                <span className="project-row-badges">
                  {pending > 0 && (
                    <Badge tone="warning">
                      {pending} {t("pendingApprovalBadge")}
                    </Badge>
                  )}
                  {duplicateProjectIds.has(copy.projectId) && (
                    <Badge tone="warning">{t("workingCopyBadge")}</Badge>
                  )}
                </span>

                <span className="project-row-tail">
                  {!isServer && !publicSandbox && can(copy, "design_get_context") &&
                    <GitAutoSyncStatus target="project" targetId={projectKey ?? copy.workingCopyId} client={client}
                      onPull={projectKey ? () => navigateEditor(accountHref("projects", projectKey)) : undefined} path={projectKey
                      ? "/api/external/projects/" + encodeURIComponent(projectKey) + "/git-auto-sync"
                      : "/api/working-copies/" + encodeURIComponent(copy.workingCopyId) + "/git-auto-sync"} />}
                  {projectKey && copy.memberCount !== undefined && (
                    <Button variant="ghost" className="project-member-count" aria-label={t("projectAccess")}
                      data-tooltip={t("projectAccess")}
                      onClick={event => {
                        event.stopPropagation();
                        navigateEditor(accountHref("projects", projectKey));
                      }}>
                      <ProjectMemberCount count={copy.memberCount} />
                    </Button>
                  )}
                  <UiButton variant="ghost" size="sm" type="button" className="project-row-trigger"
                    aria-label={`${t("projectCanvasList")}: ${title}`} aria-expanded={expanded} aria-controls={detailsId}
                    onClick={() => {
                      setDirError("");
                      onExpanded(expanded ? null : copy.workingCopyId);
                    }}>
                    <Icon name="arrow" size={15} className="project-chevron" />
                  </UiButton>
                </span>
              </div>

              <ProjectReveal id={detailsId} expanded={expanded}>
                <HomeProjectDetails
                  copy={copy}
                  title={title}
                  systemId={systemId}
                  linkedSystem={linkedSystem}
                  componentDirs={componentDirs}
                  sharedPackageDirs={sharedPackageDirs}
                  canSetDs={can(copy, "design_set_project_design_system")}
                  canManageDirs={!isServer && can(copy, "design_manage_project_component_dirs")}
                  canDeleteCanvas={canDeleteCanvas(copy)}
                  dirBusyKey={dirBusyKey}
                  dirError={dirError}
                  onChangeProjectDs={onChangeProjectDs}
                  onOpenDesignSystem={onOpenDesignSystem}
                  onAddComponentDir={setAddingDirCopy}
                  onRemoveComponentDir={(c, dirPath) => void removeComponentDir(c, dirPath)}
                  onOpenCanvas={onOpenCanvas}
                  onOpenProject={onOpenProject}
                  onDeleteCanvas={onDeleteCanvas}
                />
              </ProjectReveal>
              {infoId === copy.workingCopyId && <ProjectInfoDialog client={client} copy={copy} title={title}
                systems={designSystems} canChange={can(copy, "design_set_project_design_system")}
                onRefresh={onRefreshProjects} onClose={() => setInfoId(undefined)} />}
            </div>
          );
        })}
      </div>

      {addingDirCopy && (
        <AddComponentFolderDialog
          client={client}
          copy={addingDirCopy}
          existingDirs={dirsByCopy[addingDirCopy.workingCopyId]?.componentDirs ?? addingDirCopy.componentDirs ?? []}
          onSaved={async (result) => {
            setDirsByCopy((curr) => ({ ...curr, [addingDirCopy.workingCopyId]: result }));
            await onRefreshProjects?.();
          }}
          onClose={() => setAddingDirCopy(null)}
        />
      )}
    </>
  );
}
