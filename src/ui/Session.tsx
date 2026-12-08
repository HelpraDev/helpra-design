import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { ProjectPicker } from "./Entry.js";
import type { ProjectAction } from "./entry.types.js";
import { Button } from "./primitives.js";
import { Toast } from "./Toaster.js";
import {
  listRecentsOutputSchema,
  registrySchema,
  type DesignSystemCatalogItem,
  type OpenProject,
  type ProjectCanvasSummary,
  type WorkingCopy,
} from "./homeModels.js";
import type { ProjectOpenFailure } from "./ProjectWorkbenchRoute.js";
import { publicationCheckExpiresAt } from "./publicationPresentation.js";
import { publicSandbox } from "./publicSandbox.js";
import { useExternalProjectAccess } from "./external/useProjectAccess.js";
import type { HomeAccount } from "./external/HomeAccountMenu.js";
import type { ExternalProjectCatalog } from "./external/ExternalHome.js";
import { navigateEditor, navigateExternal } from "./external/navigation.js";
import { CanvasLoading } from "./CanvasLoading.js";
import { useHomeCollections } from "./useHomeCollections.js";
import { gitHubStarPromptAvailable, registerGitHubStarVisit } from "./githubStarPrompt.js";
import type { SystemReaderBootstrap } from '../contracts/system-reader.js';
import {
  LazyRouteSlot,
  LazyStandaloneSystemView,
  LazyWorkbench,
  SystemRouteLoading,
} from "./lazyViews.js";
import { SessionModals, type SystemDialogState } from "./SessionModals.js";
import { setCanvasPageQuery } from "./canvasNavigation.js";
import { openLocalRoute, useLocalSessionHistory } from "./localSessionHistory.js";
import { changeEditorScreen } from "./editorRouteMotion.js";
export function Session({
  client,
  copies: initialCopies,
  onSignOut,
  sandboxView,
  externalHome,
  externalCatalog,
  systemBootstrap,
  routeQuery = location.search,
}: {
  client: DesignClient;
  copies: WorkingCopy[];
  onSignOut: () => void;
  sandboxView?: "editor" | "home" | "system";
  externalHome?: HomeAccount;
  externalCatalog?: ExternalProjectCatalog;
  systemBootstrap?: SystemReaderBootstrap;
  routeQuery?: string;
}) {
  const [localCopies, setCopies] = useState(initialCopies);
  const copies = externalCatalog || sandboxView === "editor" ? initialCopies : localCopies;
  const refreshExternalProjects = externalCatalog?.refresh;
  const [projectNames, setProjectNames] = useState<Partial<Record<string, string>>>({});
  const [projectsError, setProjectsError] = useState("");
  const [publicationTime, setPublicationTime] = useState(Date.now);
  const projectsRequest = useRef(0);
  const pendingProjectSelection = useRef<AbortController | null>(null);
  const sandboxPreview = sandboxView === "home" || sandboxView === "system";
  const [copy, setCopy] = useState<WorkingCopy | null>(() => {
    const query = new URLSearchParams(routeQuery);
    if (sandboxView === "editor" && !query.has("systemId") && query.get("view") !== "home")
      return copies[0] ?? null;
    return copies.find(entry => entry.workingCopyId === query.get("workingCopyId")) ?? null;
  });
  const [opened, setOpened] = useState<OpenProject | null>(null);
  const [action, setAction] = useState<ProjectAction | null>(null);
  const [openedSystemId, setOpenedSystemId] = useState<string | null>(
    () => sandboxView === "system"
      ? copies[0]?.designSystemRef?.systemId ?? null
      : new URLSearchParams(routeQuery).get("systemId"),
  );
  const [systemMenuRequested, setSystemMenuRequested] = useState(false);
  const home = !copy && !opened && !openedSystemId;
  useEffect(() => () => pendingProjectSelection.current?.abort(), [client, home, routeQuery]);
  const starPromptAvailable = gitHubStarPromptAvailable(client.identity?.mode, externalHome?.admin === true);
  useEffect(() => {
    if (starPromptAvailable) registerGitHubStarVisit();
  }, [starPromptAvailable]);
  const { designSystems, designSystemsLoading, designSystemsError, recents, recentsLoading, recentsError, touchRecent,
    refreshDesignSystems, refreshRecents } = useHomeCollections(client, home, home || systemMenuRequested, copies);
  const [systemDialog, setSystemDialog] = useState<SystemDialogState | null>(null);
  const [editingCopy, setEditingCopy] = useState<WorkingCopy | null>(null);
  const [removingCopy, setRemovingCopy] = useState<WorkingCopy | null>(null);
  const [changingDsCopy, setChangingDsCopy] = useState<WorkingCopy | null>(null);
  const [deletingCanvas, setDeletingCanvas] = useState<{ copy: WorkingCopy; canvas: ProjectCanvasSummary } | null>(null);
  const [openFailure, setOpenFailure] = useState<{ failure: ProjectOpenFailure; retryCopy?: WorkingCopy } | null>(null);
  const access = useExternalProjectAccess(client, (copy ?? opened)?.capabilities);
  const serverPicker = client.identity?.mode === "server" && !copy && !opened;
  useLocalSessionHistory(!externalCatalog && !sandboxView, query => {
    setAction(null);
    setOpened(null);
    setCopy(copies.find(entry => entry.workingCopyId === query.get("workingCopyId")) ?? null);
    setOpenedSystemId(query.get("systemId"));
  });
  const handleProjectName = useCallback((workingCopyId: string, name: string) => {
    setProjectNames((previous) =>
      previous[workingCopyId] === name
        ? previous
        : { ...previous, [workingCopyId]: name },
    );
  }, []);
  const handleOpenFailure = useCallback((failure: ProjectOpenFailure) => {
    changeEditorScreen("home", () => {
      setOpenFailure({ failure, ...(copy ? { retryCopy: copy } : {}) });
      setCopy(null);
      setOpened(null);
    }, false);
  }, [copy]);
  // Start fetching the Workbench/SystemView chunks in parallel with project topology/system API calls,
  // and warm Workbench in idle time after Home is interactive so opening a canvas has zero chunk delay.
  useEffect(() => {
    if (copy || opened) {
      LazyWorkbench.preload();
      return;
    }
    if (!home || publicSandbox) return;
    const timer = setTimeout(() => { LazyWorkbench.preload(); }, 450);
    return () => clearTimeout(timer);
  }, [copy, opened, home]);
  useEffect(() => {
    if (openedSystemId) LazyStandaloneSystemView.preload();
  }, [openedSystemId]);
  // Bind Home-owned lazy dialogs to the Home route so a slow chunk can never open atop a canvas or DS view.
  useEffect(() => {
    if (home) return;
    setAction(null);
    setEditingCopy(null);
    setRemovingCopy(null);
    setChangingDsCopy(null);
    setDeletingCanvas(null);
    setOpenFailure(null);
  }, [home]);

  const refreshProjects = useCallback(
    async (signal?: AbortSignal) => {
      if (refreshExternalProjects) return refreshExternalProjects(true);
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
    [client, refreshExternalProjects],
  );

  const refreshHomeCatalog = useCallback(async () => {
    await Promise.all([refreshProjects(), refreshDesignSystems(true), refreshRecents(true)]);
  }, [refreshProjects, refreshDesignSystems, refreshRecents]);
  useEffect(() => {
    if (!access.accessLost) return;
    if (refreshExternalProjects && location.pathname === "/") navigateExternal("/", true);
    setCopy(null);
    setOpened(null);
    void refreshHomeCatalog();
  }, [access.accessLost, refreshExternalProjects, refreshHomeCatalog]);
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
    if (sandboxView === "editor") {
      navigateEditor("?view=home");
      return;
    }
    if (externalCatalog) {
      navigateExternal(openedSystemId ? "/?view=design-systems" : "/");
      return;
    }
    const goHome = () => {
      setCopy(null);
      setOpened(null);
      setOpenedSystemId(null);
      setProjectsError("");
    };
    if (sandboxPreview) goHome();
    else openLocalRoute("", goHome);
    await refreshHomeCatalog();
  }

  function openScreen(params: URLSearchParams, show: () => void) {
    pendingProjectSelection.current?.abort();
    if (sandboxView === "editor") navigateEditor("?" + params);
    else if (externalCatalog) navigateExternal("/?" + params);
    else if (sandboxPreview) show();
    else openLocalRoute("?" + params, show);
  }

  async function selectProject(entry: WorkingCopy) {
    const recent = recents.find(item => item.kind === "canvas" && item.workingCopyId === entry.workingCopyId);
    if (recent?.kind === "canvas") {
      openProjectCanvas(entry, recent.canvasId, recent.pageId);
      return;
    }
    if (sandboxPreview || !client.can("design_list_recents")) {
      openProjectCanvas(entry);
      return;
    }
    pendingProjectSelection.current?.abort();
    const selection = new AbortController();
    pendingProjectSelection.current = selection;
    const route = location.href;
    const history = await client.operation("design_list_recents", { workingCopyId: entry.workingCopyId, limit: 1 },
      listRecentsOutputSchema, selection.signal).catch(() => undefined);
    if (selection.signal.aborted || location.href !== route) return;
    const visit = history?.items.find(item => item.kind === "canvas");
    openProjectCanvas(entry, visit?.canvasId, visit?.pageId);
  }

  function openProjectCanvas(entry: WorkingCopy, canvasId?: string, pageId?: string) {
    if (sandboxPreview) {
      window.open(new URL("./", location.href), "_blank", "noopener,noreferrer");
      return;
    }
    projectsRequest.current += 1;
    const targetCanvasId = canvasId ?? entry.canvases?.[0]?.id;
    const params = new URLSearchParams();
    params.set("workingCopyId", entry.workingCopyId);
    if (targetCanvasId) params.set("canvasId", targetCanvasId);
    setCanvasPageQuery(params, pageId);
    openScreen(params, () => {
      setAction(null);
      setOpenedSystemId(null);
      setOpened(null);
      setCopy(entry);
    });
  }

  function openSystemById(systemId: string) {
    openScreen(new URLSearchParams({ systemId }), () => {
      setAction(null);
      setCopy(null);
      setOpened(null);
      setOpenedSystemId(systemId);
    });
  }

  function openSystem(item: DesignSystemCatalogItem) {
    openSystemById(item.systemId);
  }
  function openCreatedProject(project: OpenProject) {
    const entry: WorkingCopy = { workingCopyId: project.workingCopyId, projectId: project.projectId,
      name: project.manifest.name, lastOpenedAt: new Date().toISOString(), capabilities: project.capabilities };
    if (!externalCatalog) {
      if (!sandboxView) {
        setCopies(current => [entry, ...current.filter(item => item.workingCopyId !== entry.workingCopyId)]);
        void refreshProjects();
      }
      const showProject = () => { setCopy(null); setOpened(project); };
      if (sandboxView) showProject();
      else openLocalRoute("?" + new URLSearchParams({ workingCopyId: project.workingCopyId }), showProject);
      return;
    }
    externalCatalog.update(current => current && ({ ...current, total: current.total + 1,
      projects: [entry, ...current.projects.filter(copy => copy.workingCopyId !== entry.workingCopyId)] }));
    openProjectCanvas(entry);
  }

  return (
    <>
      <div style={{ display: "contents" }} data-editor-screen={openedSystemId ? "system" : home ? "home" : "canvas"}>
      {openedSystemId ? (
        <LazyRouteSlot
          resetKey={`system:${openedSystemId}`}
          fallback={<SystemRouteLoading onBack={() => void showProjects()} />}
          errorTitle={localized("Не удалось открыть дизайн-систему")}
          onBack={() => void showProjects()}
          onRetry={LazyStandaloneSystemView.reset}
        >
          <LazyStandaloneSystemView.Component
            client={client} allowGit={externalHome?.admin}
            systemId={openedSystemId}
            bootstrap={systemBootstrap}
            systems={designSystems}
            onRequestSystems={() => setSystemMenuRequested(true)}
            onVisit={touchRecent}
            onSelectSystem={(system) => openSystem(system)}
            onBack={() => void showProjects()}
          />
        </LazyRouteSlot>
      ) : (copy || opened) && !access.accessLost ? (
        <LazyRouteSlot
          resetKey={`canvas:${(copy ?? opened)?.workingCopyId ?? ""}`}
          fallback={<CanvasLoading onBack={() => void showProjects()} />}
          errorTitle={localized("Не удалось загрузить редактор холста")}
          onBack={() => void showProjects()}
          onRetry={LazyWorkbench.reset}
        >
          <LazyWorkbench.Component
            client={access.client}
            copy={copy}
            opened={opened}
            accessLost={access.accessLost}
            visibilityVersion={access.visibilityVersion}
            aclVersion={access.client.projectAccess?.aclVersion}
            onProjects={() => void showProjects()}
            onOpenSystem={openSystemById}
            onVisit={touchRecent}
            onProjectName={handleProjectName}
            onOpenFailure={handleOpenFailure}
          />
        </LazyRouteSlot>
      ) : (
        <>
          <Toast open={Boolean(openFailure?.failure.missingDesignSystem || openFailure?.failure.error)} tone="error">
            {openFailure?.failure.missingDesignSystem ? (
              <div className="missing-ds-banner">
                <span>
                  {localized("Проекту требуется дизайн-система")}{" "}
                  <strong>{openFailure.failure.missingDesignSystem.systemId}</strong>
                  {openFailure.failure.missingDesignSystem.repo
                    ? ` (${openFailure.failure.missingDesignSystem.repo})`
                    : ""}
                  {localized(", но она не подключена на этом компьютере.")}</span>
                <div className="project-actions">
                  {client.can("design_register_design_system") && (
                    <Button
                      variant="primary"
                      onClick={() => {
                        const missing = openFailure.failure.missingDesignSystem;
                        if (!missing) return;
                        setSystemDialog({
                          request: {
                            mode: "register",
                            systemId: missing.systemId,
                            repo: missing.repo,
                          },
                          ...(openFailure.retryCopy ? { retryCopy: openFailure.retryCopy } : {}),
                        });
                      }}
                    >
                      {localized("Подключить папку") + " "}{openFailure.failure.missingDesignSystem.systemId}
                    </Button>
                  )}
                  {openFailure.failure.missingDesignSystem.repo &&
                    client.can("design_clone_design_system") && (
                      <Button
                        onClick={() => {
                          const missing = openFailure.failure.missingDesignSystem;
                          if (!missing) return;
                          setSystemDialog({
                            request: {
                              mode: "clone",
                              systemId: missing.systemId,
                              repo: missing.repo,
                            },
                            ...(openFailure.retryCopy ? { retryCopy: openFailure.retryCopy } : {}),
                          });
                        }}
                      >
                        {localized("Клонировать") + " "}{openFailure.failure.missingDesignSystem.systemId}
                      </Button>
                    )}
                </div>
              </div>
            ) : openFailure?.failure.error}
          </Toast>
          <Toast open={Boolean(projectsError)} tone="error">
            <span className="toast-message">{projectsError}</span>
            <div className="toast-actions"><Button variant="ghost" onClick={() => void showProjects()}>{localized("Повторить")}</Button></div>
          </Toast>
          <ProjectPicker
            client={client}
            copies={copies}
            copyCount={externalCatalog?.total}
            onMoreProjects={externalCatalog?.canLoadMore ? externalCatalog.more : undefined}
            loadingProjects={externalCatalog?.paging}
            moreProjectsError={externalCatalog?.pageError}
            recents={recents}
            recentsLoading={recentsLoading}
            recentsError={recentsError}
            onRetryRecents={() => void refreshRecents(true)}
            projectNames={projectNames}
            designSystems={designSystems}
            designSystemsLoading={designSystemsLoading}
            designSystemsError={designSystemsError}
            now={publicationTime}
            onSelect={(entry) => void selectProject(entry)}
            onOpenCanvas={(entry, canvasId) => openProjectCanvas(entry, canvasId)}
            onOpenRecentCanvas={(workingCopyId, canvasId, pageId) => {
              const found = copies.find((c) => c.workingCopyId === workingCopyId);
              if (found) openProjectCanvas(found, canvasId, pageId);
              else if (externalCatalog) {
                const params = new URLSearchParams({ workingCopyId, canvasId });
                setCanvasPageQuery(params, pageId);
                navigateExternal(`/?${params}`);
              }
            }}
            onOpenRecentDesignSystem={openSystemById}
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
            externalHome={externalHome}
            starPromptAvailable={home && starPromptAvailable}
          />
        </>
      )}
      </div>
      <SessionModals
        home={home}
        client={client}
        externalHome={externalHome}
        designSystems={designSystems}
        copies={copies}
        action={action}
        onClearAction={() => setAction(null)}
        onOpenCreatedProject={openCreatedProject}
        systemDialog={systemDialog}
        onSystemDialog={setSystemDialog}
        onOpenSystem={openSystem}
        onRetrySystemProject={entry => { setCopy(null); setTimeout(() => setCopy(entry), 0); }}
        onSystemConnectionError={setProjectsError}
        editingCopy={editingCopy}
        onCloseEditing={() => setEditingCopy(null)}
        onSavedMetadata={(edited, metadata) => {
          projectsRequest.current += 1;
          const update = (current: WorkingCopy[]) => current.map((item) => item.workingCopyId === edited.workingCopyId
            ? { ...item, name: metadata.name, description: metadata.description ?? undefined } : item);
          if (externalCatalog) externalCatalog.update((current) => current && { ...current, projects: update(current.projects) });
          else setCopies(update);
          void refreshRecents(true);
        }}
        removingCopy={removingCopy}
        onCloseRemoving={() => setRemovingCopy(null)}
        changingDsCopy={changingDsCopy}
        onCloseChangingDs={() => setChangingDsCopy(null)}
        deletingCanvas={deletingCanvas}
        onCloseDeletingCanvas={() => setDeletingCanvas(null)}
        onRefreshHomeCatalog={refreshHomeCatalog}
      />
    </>
  );
}
