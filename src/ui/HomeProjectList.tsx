import { useState } from "react";
import { DesignClient, errorMessage } from "./api.js";
import {
  contextSchema,
  projectComponentDirsResultSchema,
  type DesignSystemCatalogItem,
  type ProjectCanvasSummary,
  type WorkingCopy,
} from "./models.js";
import { Badge, Button, Icon } from "./primitives.js";
import { useContextMenuResolver, type ContextMenuItem } from "./ContextMenu.js";
import { AddComponentFolderDialog, HomeProjectDetails } from "./HomeProjectDetails.js";
import { publicationSummary } from "./publicationPresentation.js";
import { useWorkbenchLanguage, type Language } from "./workbenchI18n.js";

const enDateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

function formatOpenedDate(language: Language, iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return language === "ru"
    ? date.toLocaleDateString("ru-RU")
    : enDateFormat.format(date);
}

export function HomeProjectList({
  client,
  copies,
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
  const { language, t } = useWorkbenchLanguage();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [dirsByCopy, setDirsByCopy] = useState<Record<string, string[]>>({});
  const [addingDirCopy, setAddingDirCopy] = useState<WorkingCopy | null>(null);
  const [dirBusyKey, setDirBusyKey] = useState<string | null>(null);
  const [dirError, setDirError] = useState("");
  const isServer = client.identity?.mode === "server";
  const canEdit = client.can("design_update_project");
  const canRemove = client.can("design_remove_project");
  const canSetDs = client.can("design_set_project_design_system");
  const canManageDirs = client.can("design_manage_project_component_dirs") && !isServer;
  const canDeleteCanvas = client.can("design_mutate_topology") && !isServer;

  const duplicateProjectIds = new Set(
    copies
      .map((entry) => entry.projectId)
      .filter((id, index, list) => list.indexOf(id) !== index),
  );
  const systemsById = new Map(designSystems.map((item) => [item.systemId, item]));

  async function removeComponentDir(copy: WorkingCopy, relativePath: string) {
    if (!canManageDirs) return;
    const key = `${copy.workingCopyId}:${relativePath}`;
    setDirBusyKey(key);
    setDirError("");
    try {
      const ctx = await client.operation(
        "design_get_context",
        { workingCopyId: copy.workingCopyId, detail: "summary" },
        contextSchema,
      );
      const result = await client.operation(
        "design_manage_project_component_dirs",
        {
          workingCopyId: copy.workingCopyId,
          expectedRevision: ctx.contentRevision,
          operationId: `cdir-rm-${crypto.randomUUID()}`,
          action: "remove",
          relativePath,
        },
        projectComponentDirsResultSchema,
      );
      setDirsByCopy((curr) => ({ ...curr, [copy.workingCopyId]: result.componentDirs }));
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
      if (canDeleteCanvas && (copy.canvases?.length ?? 0) > 1) {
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
      ];
      if (canEdit) {
        items.push({
          id: "home-edit-project",
          label: t("rename"),
          icon: "pencil",
          onSelect: () => onEditProject(copy),
        });
      }
      if (canSetDs) {
        items.push({
          id: "home-ds-project",
          label: t("designSystem"),
          icon: "component",
          onSelect: () => onChangeProjectDs(copy),
        });
      }
      if (canRemove) {
        items.push({ kind: "separator", id: "home-proj-sep" });
        items.push({
          id: "home-remove-project",
          label: t("removeFromCatalog"),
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
          const title = copy.name ?? projectNames[copy.workingCopyId] ?? copy.projectId;
          const expanded = expandedId === copy.workingCopyId;
          const componentDirs = dirsByCopy[copy.workingCopyId] ?? copy.componentDirs ?? [];
          const pending = copy.pendingApprovalCount ?? 0;
          const systemId = copy.designSystemRef?.systemId ?? "";
          const linkedSystem = systemId ? systemsById.get(systemId) : undefined;
          const openedLabel = isServer
            ? publicationSummary(copy.publication, undefined, now)
            : `${t("openedDate")} ${formatOpenedDate(language, copy.lastOpenedAt)}`;

          return (
            <div
              key={copy.workingCopyId}
              className={`project-accordion-item ${expanded ? "expanded" : ""}`}
              data-working-copy-id={copy.workingCopyId}
            >
              <div className="project-row-bar">
                <button
                  type="button"
                  className="project-row-trigger"
                  aria-expanded={expanded}
                  data-tooltip={copy.description || undefined}
                  onClick={() => {
                    setDirError("");
                    setExpandedId((current) =>
                      current === copy.workingCopyId ? null : copy.workingCopyId,
                    );
                  }}
                >
                  <span className="project-icon-box" aria-hidden="true">
                    <Icon name="layers" size={22} />
                  </span>
                  <span className="project-row-info">
                    <span className="project-row-name">{title}</span>
                    <small className="project-row-date">{openedLabel}</small>
                  </span>
                </button>

                {(canEdit || canRemove) && (
                  <span className="project-row-actions">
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
                        aria-label={`${t("removeFromCatalog")}: ${title}`}
                        data-tooltip={t("removeFromCatalog")}
                        onClick={(event) => {
                          event.stopPropagation();
                          onRemoveProject(copy);
                        }}
                      />
                    )}
                  </span>
                )}

                <span className="project-row-badges">
                  {pending > 0 && (
                    <Badge tone="warning">
                      {pending} {t("pendingApprovalBadge")}
                    </Badge>
                  )}
                  {systemId && (
                    <Badge tone="neutral" tooltip={systemId}>
                      <span className="truncate">{systemId}</span>
                    </Badge>
                  )}
                  {duplicateProjectIds.has(copy.projectId) && (
                    <Badge tone="warning">{t("workingCopyBadge")}</Badge>
                  )}
                </span>

                <span
                  className={`project-chevron ${expanded ? "open" : ""}`}
                  aria-hidden="true"
                >
                  <Icon name="arrow" size={15} />
                </span>
              </div>

              {expanded && (
                <HomeProjectDetails
                  copy={copy}
                  title={title}
                  systemId={systemId}
                  linkedSystem={linkedSystem}
                  componentDirs={componentDirs}
                  canSetDs={canSetDs}
                  canManageDirs={canManageDirs}
                  canDeleteCanvas={canDeleteCanvas}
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
              )}
            </div>
          );
        })}
      </div>

      {addingDirCopy && (
        <AddComponentFolderDialog
          client={client}
          copy={addingDirCopy}
          existingDirs={dirsByCopy[addingDirCopy.workingCopyId] ?? addingDirCopy.componentDirs ?? []}
          onSaved={async (nextDirs) => {
            setDirsByCopy((curr) => ({ ...curr, [addingDirCopy.workingCopyId]: nextDirs }));
            await onRefreshProjects?.();
          }}
          onClose={() => setAddingDirCopy(null)}
        />
      )}
    </>
  );
}
