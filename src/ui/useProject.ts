import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ArtboardTransitionsPatch } from "../contracts/screen-transition.js";
import type { ArtboardAppearanceUpdate } from "./projectSourceEvents.js";
import { RenderSourceChanges } from "./renderSourceChanges.js";
import { useProjectSourceWatch } from "./useProjectSourceWatch.js";
import { saveName, type NameEdit } from "./projectNames.js";
import { useProjectComments } from "./useProjectComments.js";
import { patchTopologyApprovals } from "./approvals/approvalUtils.js";
import { createApprovalOrder, type ApprovalCommitUpdate } from "./approvals/approvalOrder.js";
import { patchTopologyTransitions } from "./transitions/transitionUtils.js";
import { patchArtboard, type ArtboardEdit } from "./projectArtboardEdits.js";
import type { ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import { loadTopology, type LoadedTopology } from "./loadTopology.js";
import { createProjectRefresh, type ProjectRefreshRead } from "./projectRefresh.js";
import { initialCanvasView, replaceCanvasRoute, resolveOpeningCanvas, type OpeningCamera } from "./canvasNavigation.js";
import { projectSelection } from "./projectSelection.js";
import type { NavigationSelection } from "../contracts/context-navigation.types.js";
import type { Component } from "../contracts/system.js";
import { DesignClient, errorMessage } from "./api.js";
import { missingDesignSystemDetails, type MissingDesignSystemInfo } from "./ApiError.js";
import { useWorkingCopyMutationQueue } from "./workingCopyMutations.js";
import { useArtboardPropertyEdits } from "./useArtboardPropertyEdits.js";
import { useArtboardPositions } from "./useArtboardPositions.js";
import { emptyTopology, useProjectTopology } from "./useProjectTopology.js";
import {
  contextSchema,
  initialCamera,
  systemResultSchema,
  type OpenProject,
  type SystemResult,
  type WorkingCopy,
} from "./models.js";
import { useCanvasUiState } from "./useCanvasUiState.js";
import { createCameraStore } from "./cameraStore.js";
import { useProjectRevisions } from "./useProjectRevisions.js";
export function useProject(
  client: DesignClient,
  copy: WorkingCopy | null,
  opened: OpenProject | null,
) {
  const [project, setProject] = useState<OpenProject | null>(null);
  const loadScope = useMemo(() => Symbol(), [client, copy, opened]);
  const [renderRevision, setRenderRevision] = useState<string>(opened?.contentRevision ?? "");
  const { topology, topologyStatus, setTopologyStatus, confirmedTopology, setTopology, pendingArtboard, setPendingArtboard } = useProjectTopology(loadScope);
  const [system, setSystem] = useState<SystemResult | null>(null);
  const [systemActive, setSystemActive] = useState(false);
  const [systemError, setSystemError] = useState("");
  const [systemAttempt, setSystemAttempt] = useState(0);
  const [catalog, setCatalog] = useState<{ contentRevision: string; components: Component[] }>();
  const [selectedId, setSelectedId] = useState("");
  const [openingCamera, setOpeningCamera] = useState<OpeningCamera>("pending");
  const [openingCameraSettled, setOpeningCameraSettled] = useState(false);
  const openingCameraSettledRef = useRef(false);
  const opening = useRef<ReturnType<typeof initialCanvasView> | null>(null);
  const navigationVersion = useRef(0);
  const [allPages, setAllPages] = useState(false);
  const [selectedCanvasId, setSelectedCanvasId] = useState("");
  const [selectionPage, setSelectionPage] = useState<NavigationSelection | null>(null);
  const cameraStore = useMemo(() => createCameraStore(initialCamera), []);
  const setCamera = cameraStore.set;
  const [error, setError] = useState("");
  const [missingDesignSystem, setMissingDesignSystem] = useState<MissingDesignSystemInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(true);
  const workingCopyId = copy?.workingCopyId ?? opened?.workingCopyId;
  const sourceChanges = useMemo(() => new RenderSourceChanges(), [client, workingCopyId]);
  const currentScope = useRef({ workingCopyId, revision: project?.contentRevision, visibilityVersion: project?.visibilityVersion });
  if (currentScope.current.workingCopyId !== workingCopyId)
    currentScope.current = { workingCopyId, revision: undefined, visibilityVersion: undefined };
  const topologyOpened = useRef(false);
  const approvalOrder = useMemo(createApprovalOrder, [workingCopyId]);
  const appearanceOperations = useMemo(() => new Set<string>(), [workingCopyId]);
  const epoch = useRef(0);
  const { comments, commentsError, commentListComplete, deletedCommentIds, setComments, clearComments, cancelCommentReads,
    readComments, readLiveThread, readLinkedComments, refreshComments, acknowledgeCreatedComment,
    linkedThreadPending, selectedThreadError, cancelLinkedOpening, clearClosedThreadError, loadMoreComments, reviewRefreshTimer, commentsController, liveConfirmations } =
    useProjectComments(client, workingCopyId, currentScope, epoch);
  const { revisions, mutationVersion, supersededRevisions, rememberRevision, resetRevisions,
    recordFastRevision, applySourceRevisionFastPath } = useProjectRevisions({
    workingCopyId, currentScope, sourceChanges, setProject, setComments, setRenderRevision,
  });
  const refreshSession = useRef<ReturnType<typeof createProjectRefresh> | null>(null);
  const markOpeningCameraSettled = useCallback(() => {
    if (openingCameraSettledRef.current) return;
    openingCameraSettledRef.current = true;
    setOpeningCameraSettled(true);
    setOpeningCamera("settled");
  }, []);
  const restartNavigationRead = useCallback(() => {
    if (refreshSession.current?.restartNavigationRead()) markOpeningCameraSettled();
  }, [markOpeningCameraSettled]);
  const selection = useRef<Parameters<typeof projectSelection>[1]>({
    artboardId: selectedId,
    canvasId: selectedCanvasId,
  });
  const recordNavigation = useCallback((followingThreadId?: string) => {
    navigationVersion.current += 1;
    opening.current = null;
    setBusy(false);
    cancelLinkedOpening(followingThreadId);
  }, [cancelLinkedOpening]);
  const changeAllPages = useCallback((showAll: boolean) => {
    if (showAll && !allPages) {
      recordNavigation();
      restartNavigationRead();
    }
    setAllPages(showAll);
  }, [allPages, recordNavigation, restartNavigationRead]);
  const setSelectedArtboardId = useCallback((artboardId: string) => {
    if (selection.current.artboardId === artboardId) return;
    recordNavigation();
    selection.current = { ...selection.current, artboardId };
    setSelectedId(artboardId);
    // A discussion can target a frame not yet present in the partial topology.
    if (!confirmedTopology.current.artboards.some(({ value }) => value.id === artboardId)) restartNavigationRead();
  }, [confirmedTopology, recordNavigation, restartNavigationRead]);
  const setSelectedCanvas = useCallback((canvasId: string) => {
    if (selection.current.canvasId === canvasId) return;
    cancelCommentReads(true);
    recordNavigation();
    selection.current = { artboardId: selection.current.artboardId, canvasId };
    restartNavigationRead();
    setSelectedCanvasId(canvasId);
  }, [cancelCommentReads, recordNavigation, restartNavigationRead]);
  const selectArtboardSelection = useCallback((artboardId: string, canvasId: string, pageId?: string,
    { leavingAllPages = false, followingThreadId }: { leavingAllPages?: boolean; followingThreadId?: string } = {}) => {
    const changesCanvas = selection.current.canvasId !== canvasId;
    const changesPage = pageId !== undefined && pageId !== selection.current.pageId;
    if (changesCanvas && !followingThreadId) cancelCommentReads(true);
    recordNavigation(followingThreadId);
    selection.current = { artboardId, canvasId, pageId };
    if (changesPage || changesCanvas || leavingAllPages) restartNavigationRead();
    setSelectedId(artboardId);
    setSelectedCanvasId(canvasId);
    setSelectionPage(pageId !== undefined ? { artboardId, canvasId, pageId } : null);
  }, [cancelCommentReads, recordNavigation, restartNavigationRead]);
  function clearArtboardSelection(pageId: string) {
    recordNavigation();
    const target = { artboardId: "", canvasId: selection.current.canvasId, pageId };
    selection.current = target;
    setSelectionPage(target);
    setSelectedId("");
  }

  const applyNameEdit = useCallback((edit: NameEdit) => {
    if (edit.workingCopyId !== currentScope.current.workingCopyId) return false;
    if (currentScope.current.revision === edit.contentRevision) return true;
    if (!recordFastRevision(edit.previousRevision, edit.contentRevision)) return false;
    if (edit.kind === "project") {
      setProject(current => current && { ...current, manifest: {
        ...current.manifest, name: edit.name,
        ...(edit.description !== undefined && { description: edit.description ?? undefined }),
      } });
    } else {
      setTopology(current => ({ ...current, canvases: current.canvases.map(entry => entry.value.id === edit.canvasId
        ? { ...entry, value: { ...entry.value, name: edit.name } } : entry) }));
    }
    setCatalog(current => current?.contentRevision === edit.previousRevision && current
      ? { ...current, contentRevision: edit.contentRevision } : current);
    setSystem(current => current?.contentRevision === edit.previousRevision && current
      ? { ...current, contentRevision: edit.contentRevision } : current);
    return true;
  }, [recordFastRevision, setTopology]);

  const applyArtboardPatch = useCallback((patch: ArtboardTopologyPatch) => {
    setTopology(current => patchArtboard(current, patch));
  }, [setTopology]);
  const applyArtboardEdit = useCallback((edit: ArtboardEdit) => {
    if (!edit.artboardPatch) return false;
    if (currentScope.current.revision === edit.contentRevision) return true;
    if (!recordFastRevision(edit.previousRevision, edit.contentRevision, true)) return false;
    applyArtboardPatch(edit.artboardPatch);
    return true;
  }, [applyArtboardPatch, recordFastRevision]);

  const applyApprovalUpdate = useCallback((update: ApprovalCommitUpdate) => {
    if (update.workingCopyId !== currentScope.current.workingCopyId) return;
    const accepted = approvalOrder.accept(update);
    if (accepted.length) setTopology(previous => patchTopologyApprovals(previous, accepted));
  }, [approvalOrder, setTopology]);
  const applyTransitionUpdate = useCallback(
    (update: { previousRevision?: string; contentRevision: string; updatedArtboards: readonly ArtboardTransitionsPatch[] }) => {
      if (!workingCopyId) return;
      if (!recordFastRevision(update.previousRevision, update.contentRevision)) return;
      setTopology((previous) => patchTopologyTransitions(previous, update.updatedArtboards));
    },
    [workingCopyId, recordFastRevision, setTopology],
  );

  const applyAppearanceUpdate = useCallback(
    (update: {
      previousRevision?: string;
      contentRevision: string;
      operationId?: string;
      updated: readonly ArtboardAppearanceUpdate[];
    }) => {
      if (!workingCopyId) return false;
      if (update.operationId && appearanceOperations.has(update.operationId)) return true;
      // A previously seen content hash is valid when a new edit returns to the same descriptor.
      if (!recordFastRevision(update.previousRevision, update.contentRevision, update.previousRevision !== undefined)) return false;
      if (update.operationId) {
        appearanceOperations.add(update.operationId);
        const oldest = appearanceOperations.values().next().value;
        if (appearanceOperations.size > 256 && oldest) appearanceOperations.delete(oldest);
      }
      const byId = new Map(update.updated.map((item) => [item.artboardId, item]));
      setTopology((previous) => ({
        ...previous,
        artboards: previous.artboards.map((entry) => {
          const patch = byId.get(entry.value.id);
          if (!patch) return entry;
          if (patch.artboard) return { ...entry, value: { ...patch.artboard, approval: entry.value.approval } };
          if (patch.position) return { ...entry, value: { ...entry.value, position: patch.position } };
          return { ...entry, value: { ...entry.value, borderRadius: patch.borderRadius } };
        }),
      }));
      return true;
    },
    [workingCopyId, recordFastRevision, appearanceOperations, setTopology],
  );

  const readProject = useCallback<ProjectRefreshRead>(
    async (signal, reason, continueInBackground) => {
      if (!workingCopyId) return false;
      const requestEpoch = epoch.current;
      const startMutation = mutationVersion.current;
      const startNavigation = navigationVersion.current;
      const currentRequest = () => requestEpoch === epoch.current && !signal.aborted;
      try {
        if (reason === "poll" && topologyOpened.current) {
          const summary = await client.operation("design_get_context", { workingCopyId, detail: "summary" }, contextSchema, signal);
          if (!currentRequest()) return false;
          if (summary.workingCopyId === workingCopyId && summary.contentRevision === currentScope.current.revision &&
              summary.visibilityVersion === currentScope.current.visibilityVersion) {
            setTopologyStatus("ready");
            setOnline(true);
            setError("");
            setMissingDesignSystem(null);
            if (!commentsController.current) void readComments(summary.contentRevision);
            return true;
          }
        }
        const applyContext = (context: LoadedTopology, complete = true): boolean => {
          if (!currentRequest()) return false;
          if (!context.manifest) throw new Error(localized("В проекте нет описания системы или структуры холстов."));
          if (
            mutationVersion.current !== startMutation &&
            supersededRevisions.current.has(context.contentRevision)
          ) {
            return false;
          }
          const nextTopology = context.topology;
          const intent = opening.current;
          const current = selection.current;
          let target = projectSelection(nextTopology, current, context.navigationSelection, complete);
          if (startNavigation !== navigationVersion.current &&
              (!target || target.artboardId !== current.artboardId || target.canvasId !== current.canvasId)) {
            // Keep the selected frame mounted until a fresh read can confirm whether it still exists.
            return false;
          }
          if (!target) return false;
          if (intent) {
            const resolved = resolveOpeningCanvas(nextTopology, target, intent, complete);
            if (!resolved) return false;
            target = resolved.selection;
            if (resolved.focus && (!openingCameraSettledRef.current || intent.restore))
              setOpeningCamera({ artboardId: target.artboardId || null });
            if (complete) opening.current = null;
          } else if (complete) {
            // User navigation cleared opening intent before initial focus resolved; allow UI state writes.
            markOpeningCameraSettled();
          }
          // Keep the opening surface until this page has content or the final chunk confirms it is empty.
          if (intent && !complete && !nextTopology.artboards.some(({ value }) => value.pageId === target.pageId) &&
              !nextTopology.pages.some(({ value }) => value.id === target.pageId && value.annotations?.length)) return false;
          if (currentScope.current.revision !== context.contentRevision) {
            for (const [id, scope] of liveConfirmations.current) {
              if (scope.workingCopyId !== workingCopyId || scope.revision !== context.contentRevision)
                liveConfirmations.current.delete(id);
            }
          }
          currentScope.current = { workingCopyId, revision: context.contentRevision, visibilityVersion: context.visibilityVersion };
          setProject({
            projectId: context.projectId,
            workingCopyId,
            manifest: context.manifest,
            contentRevision: context.contentRevision,
            visibilityVersion: context.visibilityVersion,
            publication: context.publication,
            diagnostics: context.warnings ?? [],
          });
          setRenderRevision(context.contentRevision);
          setTopology(approvalOrder.merge(nextTopology, context.approvalSequences));
          if (context.components) setCatalog({ contentRevision: context.contentRevision, components: context.components });
          setOnline(true);
          setError("");
          setMissingDesignSystem(null);
          rememberRevision(context.contentRevision);
          selection.current = target;
          setSelectedId(target.artboardId);
          setSelectedCanvasId(target.canvasId);
          setSelectionPage(target);
          return true;
        };
        // An open workbench keeps its topology and interaction state until the new snapshot is complete.
        if (!topologyOpened.current) setTopologyStatus("loading");
        const context = await loadTopology(client, workingCopyId, signal, (partial) => {
          if (topologyOpened.current || !currentRequest()) return;
          // The link's UI deadline releases the canvas while the owned project read continues.
          if (opening.current?.threadId) continueInBackground();
          if (!partial.topology.artboards.length && partial.nextCursor) return;
          applyContext(partial, false);
        }, selection.current.artboardId || undefined);
        if (!currentRequest()) return false;
        const linkedThread = opening.current?.threadId;
        if (!context || context.topologyIncomplete) {
          if (context && !topologyOpened.current) applyContext(context, false);
          setTopologyStatus("ready");
          return true;
        }
        if (!applyContext(context)) {
          void refreshSession.current?.refresh();
          return false;
        }
        topologyOpened.current = true;
        setTopologyStatus("ready");
        if (linkedThread && startNavigation === navigationVersion.current) void readLinkedComments(context.contentRevision, linkedThread);
        else void readComments(context.contentRevision);
        return true;
      } catch (reason) {
        if (requestEpoch === epoch.current && (!signal.aborted || signal.reason?.name === "TimeoutError")) {
          setTopologyStatus("failed");
          setError(errorMessage(signal.aborted ? signal.reason : reason));
          setMissingDesignSystem(missingDesignSystemDetails(reason));
          setOnline(false);
        }
        return false;
      }
    },
    [client, workingCopyId, approvalOrder, readComments, readLinkedComments, setTopology, setTopologyStatus,
      rememberRevision, markOpeningCameraSettled]);
  const refresh = useCallback(() => {
    setSystemAttempt((attempt) => attempt + 1);
    return refreshSession.current?.refresh() ?? Promise.resolve(false);
  }, []);
  const enqueueMutation = useWorkingCopyMutationQueue(workingCopyId, currentScope, refresh);
  const { visibleTopology, pendingArtboardEdits, editArtboardProperties } = useArtboardPropertyEdits({
    client, workingCopyId, topology, confirmedTopology, enqueueMutation, applyAppearanceUpdate, refresh,
  });
  const { layoutTopology, saveArtboardPositions } = useArtboardPositions({
    client, workingCopyId, topology: visibleTopology, confirmedTopology, enqueueMutation, applyAppearanceUpdate, refresh,
  });
  const displayedTopology = useMemo(() => pendingArtboard ? patchArtboard(layoutTopology, pendingArtboard) : layoutTopology, [pendingArtboard, layoutTopology]);
  useEffect(() => {
    const preserveView = topologyOpened.current && currentScope.current.revision !== undefined && client.identity?.mode === "external";
    const saved = copy?.uiState;
    const view = preserveView ? null : initialCanvasView(saved);
    opening.current = view;
    epoch.current += 1;
    const requestEpoch = epoch.current;
    const session = createProjectRefresh(readProject);
    refreshSession.current = session;
    topologyOpened.current = false;
    resetRevisions();
    setTopology(emptyTopology);
    setPendingArtboard(null);
    setSystem(null);
    setCatalog(undefined);
    setSystemError("");
    liveConfirmations.current.clear();
    clearComments();
    const initiallySettled = Boolean(preserveView || !view || view.restore);
    openingCameraSettledRef.current = initiallySettled;
    setOpeningCameraSettled(initiallySettled);
    setOpeningCamera(initiallySettled ? "settled" : "pending");
    if (view) {
      const { artboardId, canvasId, pageId, restore } = view;
      setAllPages(view.allPages);
      selection.current = { artboardId, canvasId, pageId };
      setSelectionPage(!artboardId && pageId ? { artboardId, canvasId, pageId } : null);
      setSelectedId(artboardId);
      setSelectedCanvasId(canvasId);
      setCamera(restore && saved ? saved.camera : initialCamera);
    }
    setProject(null);
    setRenderRevision(opened?.contentRevision ?? "");
    setError("");
    setMissingDesignSystem(null);
    setBusy(true);
    void session.refresh().finally(() => {
      if (requestEpoch === epoch.current) setBusy(false);
    });
    return () => {
      epoch.current += 1;
      session.dispose();
      cancelCommentReads();
      if (refreshSession.current === session) refreshSession.current = null;
    };
  }, [workingCopyId, readProject, copy, opened, clearComments, cancelCommentReads, setTopology, setPendingArtboard, client, resetRevisions]);
  useEffect(() => {
    if (!systemActive || !project || system?.contentRevision === project.contentRevision) return;
    const controller = new AbortController();
    const requestEpoch = epoch.current;
    void client.operation(
      "design_get_system",
      { workingCopyId: project.workingCopyId, contentRevision: project.contentRevision },
      systemResultSchema,
      controller.signal,
    ).then((result) => {
      if (!controller.signal.aborted && requestEpoch === epoch.current) {
        setSystem(result);
        setSystemError("");
        setCatalog({ contentRevision: result.contentRevision, components: result.components });
      }
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted && requestEpoch === epoch.current) setSystemError(errorMessage(reason));
    });
    return () => controller.abort();
  }, [client, project?.workingCopyId, project?.contentRevision, systemActive, system?.contentRevision, systemAttempt]);
  async function rename(change: Parameters<typeof saveName>[2]) {
    if (!workingCopyId) return;
    try {
      await enqueueMutation(async (expectedRevision, isCurrent) => {
        const edit = await saveName(client, workingCopyId, { ...change, expectedRevision });
        if (isCurrent() && !applyNameEdit(edit)) await refresh();
      });
    } catch (reason) {
      if (currentScope.current.workingCopyId === workingCopyId) setError(errorMessage(reason));
    }
  }

  const poll = useCallback(() => void refreshSession.current?.refresh("poll"), []);
  const workflowChanges = useProjectSourceWatch({
    client, workingCopyId, currentScope, sourceChanges, refresh, poll, setOnline, refreshComments, readLiveThread, reviewRefreshTimer,
    applyApprovalUpdate, applyArtboardEdit, applyNameEdit, applyTransitionUpdate, applyAppearanceUpdate, applySourceRevisionFastPath,
  });
  useEffect(() => {
    const url = new URL(location.href);
    if (!topologyOpened.current || !workingCopyId || (client.identity?.mode === "external" &&
        (url.pathname !== "/" || url.searchParams.get("workingCopyId") !== workingCopyId))) return;
    replaceCanvasRoute(url, workingCopyId, selectedCanvasId, selectedId, allPages ? "*" :
      !selectedId && selectionPage?.canvasId === selectedCanvasId ? selectionPage.pageId : undefined);
  }, [busy, client, workingCopyId, selectedId, selectedCanvasId, selectionPage, allPages]);

  useCanvasUiState(client, !busy && topologyOpened.current && openingCameraSettled ? workingCopyId : undefined, {
    selectedIds: [selectedId, selectedCanvasId].filter(Boolean), pageId: allPages ? "*" : selectionPage?.pageId,
  }, cameraStore, setOnline);

  return {
    project,
    topologyStatus,
    sourceChanges,
    renderRevision: renderRevision || project?.contentRevision || "",
    topology: displayedTopology,
    enqueueMutation, pendingArtboardEdits, editArtboardProperties, saveArtboardPositions,
    system: system?.contentRevision === project?.contentRevision ? system : null,
    setSystemActive,
    components: catalog && catalog.contentRevision === project?.contentRevision ? catalog.components : [],
    comments,
    commentListComplete,
    deletedCommentIds,
    selectedId,
    openingCamera,
    openingCameraSettled,
    markOpeningCameraSettled,
    allPages,
    setAllPages: changeAllPages,
    clearArtboardSelection,
    selectArtboardSelection,
    setSelectedId: setSelectedArtboardId,
    selectedCanvasId,
    setSelectedCanvasId: setSelectedCanvas,
    selectedPageId: selectionPage?.artboardId === selectedId && selectionPage.canvasId === selectedCanvasId ? selectionPage.pageId : "",
    cameraStore,
    setCamera,
    error: [error, commentsError, systemActive ? systemError : ""].filter(Boolean).join(" "),
    selectedThreadError, clearClosedThreadError,
    missingDesignSystem,
    busy: busy || linkedThreadPending,
    online,
    revisions,
    refresh,
    pendingArtboardId: pendingArtboard?.artboardId, setPendingArtboard, applyArtboardPatch, applyArtboardEdit,
    applyApprovalUpdate,
    workflowChanges,
    applyTransitionUpdate,
    rename,
    refreshComments,
    acknowledgeCreatedComment,
    loadMoreComments,
  };
}
