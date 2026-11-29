import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { ProjectDialog, ProjectPicker } from "./Entry.js";
import {
  DesignSystemDialog,
  type DesignSystemDialogRequest,
} from "./DesignSystemsCatalog.js";
import {
  ChangeProjectDsDialog,
  DeleteCanvasDialog,
  EditProjectDialog,
  RemoveProjectDialog,
} from "./HomeModals.js";
import { StandaloneSystemView } from "./SystemView.js";
import type { ProjectAction } from "./entry.types.js";
import { Button, Empty, Notice } from "./primitives.js";
import { Brand } from "./Brand.js";
import {
  designSystemsListSchema,
  listRecentsOutputSchema,
  projectSchema,
  registrySchema,
  touchRecentOutputSchema,
  type DesignSystemCatalogItem,
  type OpenProject,
  type ProjectCanvasSummary,
  type RecentItem,
  type WorkingCopy,
} from "./models.js";
import { useProject } from "./useProject.js";
import { Workbench } from "./Workbench.js";
import { publicationCheckExpiresAt } from "./publicationPresentation.js";
import { publicSandbox } from "./publicSandbox.js";

export function Session({
  client,
  copies: initialCopies,
  onSignOut,
  sandboxView,
}: {
  client: DesignClient;
  copies: WorkingCopy[];
  onSignOut: () => void;
  sandboxView?: "editor" | "home" | "system";
}) {
  const [copies, setCopies] = useState(initialCopies);
  const [recents, setRecents] = useState<RecentItem[]>([]);
  const [projectNames, setProjectNames] = useState<
    Partial<Record<string, string>>
  >({});
  const [projectsError, setProjectsError] = useState("");
  const [publicationTime, setPublicationTime] = useState(Date.now);
  const projectsRequest = useRef(0);
  const sandboxPreview = sandboxView === "home" || sandboxView === "system";
  const [copy, setCopy] = useState<WorkingCopy | null>(() => {
    const query = new URLSearchParams(location.search);
    if (sandboxView === "editor" && !query.has("systemId") && query.get("view") !== "home")
      return copies[0] ?? null;
    return copies.find(entry => entry.workingCopyId === query.get("workingCopyId")) ?? null;
  });
  const [opened, setOpened] = useState<OpenProject | null>(null);
  const [action, setAction] = useState<ProjectAction | null>(null);
  const [designSystems, setDesignSystems] = useState<DesignSystemCatalogItem[]>([]);
  const [designSystemsError, setDesignSystemsError] = useState("");
  const [openedSystemId, setOpenedSystemId] = useState<string | null>(
    () => sandboxView === "system"
      ? copies[0]?.designSystemRef?.systemId ?? null
      : new URLSearchParams(location.search).get("systemId"),
  );
  const [systemDialog, setSystemDialog] = useState<{
    request: DesignSystemDialogRequest;
    retryCopy?: WorkingCopy;
    retryRootPath?: string;
  } | null>(null);
  const [editingCopy, setEditingCopy] = useState<WorkingCopy | null>(null);
  const [removingCopy, setRemovingCopy] = useState<WorkingCopy | null>(null);
  const [changingDsCopy, setChangingDsCopy] = useState<WorkingCopy | null>(null);
  const [deletingCanvas, setDeletingCanvas] = useState<{
    copy: WorkingCopy;
    canvas: ProjectCanvasSummary;
  } | null>(null);

  const state = useProject(client, copy, opened);
  const serverPicker = client.identity?.mode === "server" && !copy && !opened;
  const refreshDesignSystems = useCallback(
    async (signal?: AbortSignal) => {
      if (!client.can("design_list_design_systems")) return;
      try {
        const result = await client.operation(
          "design_list_design_systems",
          {},
          designSystemsListSchema,
          signal,
        );
        if (!signal?.aborted) {
          setDesignSystems(result.systems);
          setDesignSystemsError("");
        }
      } catch (reason) {
        if (!signal?.aborted) setDesignSystemsError(errorMessage(reason));
      }
    },
    [client],
  );

  const refreshRecents = useCallback(
    async (signal?: AbortSignal) => {
      if (!client.can("design_list_recents")) return;
      try {
        const result = await client.operation(
          "design_list_recents",
          { limit: 4 },
          listRecentsOutputSchema,
          signal,
        );
        if (!signal?.aborted) setRecents(result.items);
      } catch {
        // Recents are non-blocking navigation convenience.
      }
    },
    [client],
  );

  const touchRecentCanvas = useCallback(
    (workingCopyId: string, canvasId: string) => {
      if (!client.can("design_touch_recent")) return;
      void client
        .operation(
          "design_touch_recent",
          { kind: "canvas", workingCopyId, canvasId },
          touchRecentOutputSchema,
        )
        .then(() => refreshRecents())
        .catch(() => undefined);
    },
    [client, refreshRecents],
  );

  const touchRecentDesignSystem = useCallback(
    (systemId: string) => {
      if (!client.can("design_touch_recent")) return;
      void client
        .operation(
          "design_touch_recent",
          { kind: "design_system", systemId },
          touchRecentOutputSchema,
        )
        .then(() => refreshRecents())
        .catch(() => undefined);
    },
    [client, refreshRecents],
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      refreshDesignSystems(controller.signal),
      refreshRecents(controller.signal),
    ]);
    return () => controller.abort();
  }, [refreshDesignSystems, refreshRecents]);

  useEffect(() => {
    const project = state.project;
    if (!project) return;
    setProjectNames((previous) =>
      previous[project.workingCopyId] === project.manifest.name
        ? previous
        : { ...previous, [project.workingCopyId]: project.manifest.name },
    );
  }, [state.project]);

  const refreshProjects = useCallback(
    async (signal?: AbortSignal) => {
      const request = ++projectsRequest.current;
      setPublicationTime(Date.now());
      try {
        const result = await client.operation(
          "design_list_projects",
          {},
          registrySchema,
          signal,
        );
        if (!signal?.aborted && request === projectsRequest.current) {
          setCopies(result.projects);
          setProjectsError("");
          setPublicationTime(Date.now());
        }
      } catch (reason) {
        if (!signal?.aborted && request === projectsRequest.current)
          setProjectsError(errorMessage(reason));
      }
    },
    [client],
  );

  const refreshHomeCatalog = useCallback(async () => {
    await Promise.all([refreshProjects(), refreshDesignSystems(), refreshRecents()]);
  }, [refreshProjects, refreshDesignSystems, refreshRecents]);

  useEffect(() => {
    if (!serverPicker) return;
    const controller = new AbortController();
    let pending = false;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      if (pending) {
        setPublicationTime(Date.now());
        return;
      }
      pending = true;
      void refreshProjects(controller.signal).finally(() => {
        pending = false;
      });
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      controller.abort();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [refreshProjects, serverPicker]);

  useEffect(() => {
    if (!serverPicker) return;
    const now = Date.now();
    const expirations = copies
      .flatMap(({ publication }) =>
        publication?.freshness === "current" &&
        Date.parse(publication.checkedAt) <= now
          ? [publicationCheckExpiresAt(publication) + 1]
          : [],
      )
      .filter((time) => time > now);
    if (!expirations.length) return;
    const timer = setTimeout(
      () => setPublicationTime(Date.now()),
      Math.min(...expirations) - now,
    );
    return () => clearTimeout(timer);
  }, [copies, publicationTime, serverPicker]);

  async function showProjects() {
    setCopy(null);
    setOpened(null);
    setOpenedSystemId(null);
    if (!sandboxPreview) history.replaceState(null, "", sandboxView === "editor" ? "?view=home" : location.pathname);
    setProjectsError("");
    await refreshHomeCatalog();
  }

  function openProjectCanvas(entry: WorkingCopy, canvasId?: string) {
    if (sandboxPreview) {
      window.open(new URL("./", location.href), "_blank", "noopener,noreferrer");
      return;
    }
    projectsRequest.current += 1;
    const targetCanvasId = canvasId ?? entry.canvases?.[0]?.id;
    const params = new URLSearchParams();
    params.set("workingCopyId", entry.workingCopyId);
    if (targetCanvasId) {
      params.set("canvasId", targetCanvasId);
      touchRecentCanvas(entry.workingCopyId, targetCanvasId);
    }
    history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
    setOpenedSystemId(null);
    setOpened(null);
    setCopy(entry);
  }

  function openSystemById(systemId: string) {
    const params = new URLSearchParams();
    params.set("systemId", systemId);
    if (!sandboxPreview) history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
    touchRecentDesignSystem(systemId);
    setCopy(null);
    setOpened(null);
    setOpenedSystemId(systemId);
  }

  function openSystem(item: DesignSystemCatalogItem) {
    openSystemById(item.systemId);
  }

  async function handleSystemConnected() {
    const retryCopy = systemDialog?.retryCopy;
    const retryRootPath = systemDialog?.retryRootPath;
    await refreshHomeCatalog();
    if (retryRootPath && client.can("design_open_project")) {
      try {
        const project = await client.operation(
          "design_open_project",
          { rootPath: retryRootPath },
          projectSchema,
        );
        setCopy(null);
        setOpened(project);
      } catch (reason) {
        setProjectsError(errorMessage(reason));
      }
    } else if (retryCopy) {
      setCopy(null);
      setTimeout(() => setCopy(retryCopy), 0);
    }
  }

  return (
    <>
      {openedSystemId ? (
        <StandaloneSystemView
          client={client}
          systemId={openedSystemId}
          systems={designSystems}
          onSelectSystem={(system) => openSystem(system)}
          onBack={() => void showProjects()}
        />
      ) : state.project ? (
        <Workbench
          key={state.project.workingCopyId}
          client={client}
          project={state.project}
          state={state}
          onProjects={() => void showProjects()}
        />
      ) : state.busy ? (
        <main className="loading-screen">
          <Brand />
          <Empty icon="refresh" title={localized("Открытие проекта…")} />
        </main>
      ) : (
        <>
          {state.missingDesignSystem ? (
            <Notice error>
              <div className="missing-ds-banner">
                <span>
                  {localized("Проекту требуется дизайн-система")}{" "}
                  <strong>{state.missingDesignSystem.systemId}</strong>
                  {state.missingDesignSystem.repo
                    ? ` (${state.missingDesignSystem.repo})`
                    : ""}
                  {localized(", но она не подключена на этом компьютере.")}</span>
                <div className="project-actions">
                  {client.can("design_register_design_system") && (
                    <Button
                      variant="primary"
                      onClick={() =>
                        state.missingDesignSystem &&
                        setSystemDialog({
                          request: {
                            mode: "register",
                            systemId: state.missingDesignSystem.systemId,
                            repo: state.missingDesignSystem.repo,
                          },
                          ...(copy ? { retryCopy: copy } : {}),
                        })
                      }
                    >
                      {localized("Подключить папку") + " "}{state.missingDesignSystem.systemId}
                    </Button>
                  )}
                  {state.missingDesignSystem.repo &&
                    client.can("design_clone_design_system") && (
                      <Button
                        onClick={() =>
                          state.missingDesignSystem &&
                          setSystemDialog({
                            request: {
                              mode: "clone",
                              systemId: state.missingDesignSystem.systemId,
                              repo: state.missingDesignSystem.repo,
                            },
                            ...(copy ? { retryCopy: copy } : {}),
                          })
                        }
                      >
                        {localized("Клонировать") + " "}{state.missingDesignSystem.systemId}
                      </Button>
                    )}
                </div>
              </div>
            </Notice>
          ) : (
            state.error && <Notice error>{state.error}</Notice>
          )}
          {projectsError && (
            <Notice error>
              {projectsError}
              <Button onClick={() => void showProjects()}>{localized("Повторить")}</Button>
            </Notice>
          )}
          <ProjectPicker
            client={client}
            copies={copies}
            recents={recents}
            projectNames={projectNames}
            designSystems={designSystems}
            designSystemsError={designSystemsError}
            now={publicationTime}
            onSelect={(entry) => openProjectCanvas(entry)}
            onOpenCanvas={(entry, canvasId) => openProjectCanvas(entry, canvasId)}
            onOpenRecentCanvas={(workingCopyId, canvasId) => {
              const found = copies.find((c) => c.workingCopyId === workingCopyId);
              if (found) openProjectCanvas(found, canvasId);
            }}
            onOpenRecentDesignSystem={(systemId) => {
              const found = designSystems.find((s) => s.systemId === systemId);
              if (found?.available) openSystem(found);
              else if (!designSystems.length) openSystemById(systemId);
            }}
            onAction={setAction}
            onOpenDesignSystem={openSystem}
            onDesignSystemDialog={(request) => setSystemDialog({ request })}
            onRefreshDesignSystems={() => refreshHomeCatalog()}
            onEditProject={setEditingCopy}
            onRemoveProject={setRemovingCopy}
            onChangeProjectDs={setChangingDsCopy}
            onDeleteCanvas={(targetCopy, canvas) =>
              setDeletingCanvas({ copy: targetCopy, canvas })
            }
            onRefreshProjects={refreshHomeCatalog}
            onSignOut={onSignOut}
          />
        </>
      )}
      {!publicSandbox && action &&
        client.can(
          action === "clone" ? "design_clone_project" : "design_open_project",
        ) && (
          <ProjectDialog
            action={action}
            client={client}
            designSystems={designSystems}
            onOpen={(project) => {
              setCopy(null);
              setOpened(project);
            }}
            onMissingDesignSystem={(info, rootPath) =>
              setSystemDialog({
                request: { mode: "register", systemId: info.systemId, repo: info.repo },
                retryRootPath: rootPath,
              })
            }
            onClose={() => setAction(null)}
          />
        )}
      {!publicSandbox && systemDialog && (
        <DesignSystemDialog
          client={client}
          request={systemDialog.request}
          onSaved={() => void handleSystemConnected()}
          onClose={() => setSystemDialog(null)}
        />
      )}
      {!publicSandbox && editingCopy && (
        <EditProjectDialog
          client={client}
          copy={editingCopy}
          onSaved={(metadata) => {
            projectsRequest.current += 1;
            setCopies(current => current.map(item => item.workingCopyId === editingCopy.workingCopyId
              ? { ...item, name: metadata.name, description: metadata.description ?? undefined } : item));
            void refreshRecents();
          }}
          onClose={() => setEditingCopy(null)}
        />
      )}
      {!publicSandbox && removingCopy && (
        <RemoveProjectDialog
          client={client}
          copy={removingCopy}
          onRemoved={refreshHomeCatalog}
          onClose={() => setRemovingCopy(null)}
        />
      )}
      {!publicSandbox && changingDsCopy && (
        <ChangeProjectDsDialog
          client={client}
          copy={changingDsCopy}
          designSystems={designSystems}
          onSaved={refreshHomeCatalog}
          onClose={() => setChangingDsCopy(null)}
        />
      )}
      {!publicSandbox && deletingCanvas && (
        <DeleteCanvasDialog
          client={client}
          copy={deletingCanvas.copy}
          canvas={deletingCanvas.canvas}
          onDeleted={refreshHomeCatalog}
          onClose={() => setDeletingCanvas(null)}
        />
      )}
    </>
  );
}
