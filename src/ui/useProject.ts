import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ArtboardTransitionsPatch } from "../contracts/screen-transition.js";
import type { ArtboardAppearanceUpdate } from "./projectSourceEvents.js";
import { useProjectSourceWatch } from "./useProjectSourceWatch.js";
import { saveName, type NameEdit } from "./projectNames.js";
import { useProjectComments } from "./useProjectComments.js";
import { patchTopologyApprovals } from "./approvals/approvalUtils.js";
import { createApprovalOrder, type ApprovalCommitUpdate } from "./approvals/approvalOrder.js";
import { patchTopologyTransitions } from "./transitions/transitionUtils.js";
import { patchArtboard, type ArtboardEdit } from "./projectArtboardEdits.js";
import type { ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import { loadTopology, type LoadedTopology } from "./loadTopology.js";
import { createProjectRefresh } from "./projectRefresh.js";
import { initialCanvasView, resolveCanvasNavigation } from "./canvasNavigation.js";
import { projectSelection } from "./projectSelection.js";
import type { NavigationSelection } from "../contracts/context-navigation.types.js";
import type { Component } from "../contracts/system.js";
import { DesignClient, errorMessage } from "./api.js";
import { missingDesignSystemDetails, type MissingDesignSystemInfo } from "./ApiError.js";
import { useWorkingCopyMutationQueue } from "./workingCopyMutations.js";
import { useArtboardPropertyEdits } from "./useArtboardPropertyEdits.js";
import { emptyTopology, useProjectTopology } from "./useProjectTopology.js";
import {
  contextSchema,
  initialCamera,
  jsonSchema,
  systemResultSchema,
  type Camera,
  type OpenProject,
  type SystemResult,
  type WorkingCopy,
} from "./models.js";

export function useProject(
  client: DesignClient,
  copy: WorkingCopy | null,
  opened: OpenProject | null,
) {
  const [project, setProject] = useState<OpenProject | null>(opened);
  const [pendingArtboardId, setPendingArtboardId] = useState("");
  const [renderRevision, setRenderRevision] = useState<string>(opened?.contentRevision ?? "");
  const { topology, confirmedTopology, setTopology } = useProjectTopology();
  const [system, setSystem] = useState<SystemResult | null>(null);
  const [systemActive, setSystemActive] = useState(false);
  const [systemError, setSystemError] = useState("");
  const [systemAttempt, setSystemAttempt] = useState(0);
  const [catalog, setCatalog] = useState<{ contentRevision: string; components: Component[] }>();
  const [selectedId, setSelectedId] = useState("");
  const [openingCameraTarget, setOpeningCameraTarget] = useState<string | null>();
  const opening = useRef<ReturnType<typeof initialCanvasView> | null>(null);
  const navigationVersion = useRef(0);
  const [allPages, setAllPages] = useState(false);
  const [selectedCanvasId, setSelectedCanvasId] = useState("");
  const [selectionPage, setSelectionPage] = useState<NavigationSelection | null>(null);
  const [camera, setCamera] = useState<Camera>(initialCamera);
  const [error, setError] = useState("");
  const [missingDesignSystem, setMissingDesignSystem] = useState<MissingDesignSystemInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(true);
  const [revisions, setRevisions] = useState<string[]>([]);
  const workingCopyId = copy?.workingCopyId ?? opened?.workingCopyId;
  const currentScope = useRef({ workingCopyId, revision: project?.contentRevision });
  if (currentScope.current.workingCopyId !== workingCopyId)
    currentScope.current = { workingCopyId, revision: undefined };
  const initialized = useRef(false);
  const approvalOrder = useMemo(createApprovalOrder, [workingCopyId]);
  const appearanceOperations = useMemo(() => new Set<string>(), [workingCopyId]);
  const epoch = useRef(0);
  const { comments, commentsError, setComments, clearComments, readComments, readThread, refreshComments,
    loadMoreComments, reviewRefreshTimer, commentsController, optimisticThreads } =
    useProjectComments(client, workingCopyId, currentScope, epoch);
  const mutationVersion = useRef(0);
  const supersededRevisions = useRef(new Set<string>());
  const refreshSession = useRef<ReturnType<typeof createProjectRefresh> | null>(
    null,
  );
  const selection = useRef<Parameters<typeof projectSelection>[1]>({
    artboardId: selectedId,
    canvasId: selectedCanvasId,
  });
  const recordNavigation = useCallback(() => {
    navigationVersion.current += 1;
    opening.current = null;
  }, []);
  const changeAllPages = useCallback((showAll: boolean) => {
    if (showAll) recordNavigation();
    setAllPages(showAll);
  }, [recordNavigation]);
  const setSelectedArtboardId = useCallback((artboardId: string) => {
    if (selection.current.artboardId === artboardId) return;
    recordNavigation();
    selection.current = { artboardId, canvasId: selection.current.canvasId, pageId: !artboardId ? selection.current.pageId : undefined };
    setSelectedId(artboardId);
  }, [recordNavigation]);
  const setSelectedCanvas = useCallback((canvasId: string) => {
    if (selection.current.canvasId === canvasId) return;
    recordNavigation();
    selection.current = { artboardId: selection.current.artboardId, canvasId };
    setSelectedCanvasId(canvasId);
  }, [recordNavigation]);
  const selectArtboardSelection = useCallback((artboardId: string, canvasId: string, pageId?: string) => {
    recordNavigation();
    selection.current = { artboardId, canvasId, pageId: !artboardId ? pageId : undefined };
    setSelectedId(artboardId);
    setSelectedCanvasId(canvasId);
    setSelectionPage(pageId !== undefined ? { artboardId, canvasId, pageId } : null);
  }, [recordNavigation]);
  function clearArtboardSelection(pageId: string) {
    recordNavigation();
    const target = { artboardId: "", canvasId: selection.current.canvasId, pageId };
    selection.current = target;
    setSelectionPage(target);
    setSelectedId("");
  }

  const recordFastRevision = useCallback(
    (previousRevision: string | undefined, contentRevision: string, allowRevisionReturn = false) => {
      if (workingCopyId !== currentScope.current.workingCopyId) return false;
      const current = currentScope.current.revision;
      if (contentRevision !== current && ((!allowRevisionReturn && supersededRevisions.current.has(contentRevision)) ||
        previousRevision !== undefined && current && previousRevision !== current)) return false;
      mutationVersion.current += 1;
      if (previousRevision && previousRevision !== contentRevision) {
        supersededRevisions.current.add(previousRevision);
      }
      supersededRevisions.current.delete(contentRevision);
      currentScope.current = { workingCopyId, revision: contentRevision };
      setProject((previous) =>
        previous && previous.workingCopyId === workingCopyId
          ? { ...previous, contentRevision }
          : previous,
      );
      setComments((previous) => {
        if (!previous || previous.workingCopyId !== workingCopyId) return previous;
        if (previousRevision && previous.contentRevision !== previousRevision) return previous;
        return { ...previous, contentRevision };
      });
      setRevisions((previous) =>
        previous.includes(contentRevision) ? previous : [contentRevision, ...previous].slice(0, 50),
      );
      return true;
    },
    [workingCopyId],
  );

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
    if (currentScope.current.revision !== edit.previousRevision) return false;
    recordFastRevision(edit.previousRevision, edit.contentRevision);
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
          return { ...entry, value: { ...entry.value, borderRadius: patch.borderRadius } };
        }),
      }));
      return true;
    },
    [workingCopyId, recordFastRevision, appearanceOperations, setTopology],
  );

  const readProject = useCallback(
    async (signal: AbortSignal, reason: "change" | "poll" = "change"): Promise<boolean> => {
      if (!workingCopyId) return false;
      const requestEpoch = epoch.current;
      const startMutation = mutationVersion.current;
      const startNavigation = navigationVersion.current;
      const currentRequest = () => requestEpoch === epoch.current && !signal.aborted;
      try {
        if (reason === "poll" && initialized.current) {
          const summary = await client.operation("design_get_context", { workingCopyId, detail: "summary" }, contextSchema, signal);
          if (!currentRequest()) return false;
          if (summary.workingCopyId === workingCopyId && summary.contentRevision === currentScope.current.revision) {
            setOnline(true);
            setError("");
            setMissingDesignSystem(null);
            return await readComments(summary.contentRevision, signal);
          }
        }
        const applyContext = (context: LoadedTopology, complete = true): boolean => {
          if (!currentRequest()) return false;
          if (!context.manifest)
            throw new Error(
              localized("В проекте нет описания системы или структуры холстов."),
            );
          if (
            mutationVersion.current !== startMutation &&
            supersededRevisions.current.has(context.contentRevision)
          ) {
            return false;
          }
          const nextTopology = context.topology;
          const intent = opening.current;
          if (intent && !complete && !intent.artboardId && !intent.restore) return false;
          const current = selection.current;
          let target = projectSelection(nextTopology, current, context.navigationSelection, complete);
          if (startNavigation !== navigationVersion.current &&
              (!target || target.artboardId !== current.artboardId || target.canvasId !== current.canvasId)) {
            // Keep the selected frame mounted until a fresh read can confirm whether it still exists.
            if (complete) void refreshSession.current?.refresh();
            return false;
          }
          if (!target) return false;
          if (intent && complete) {
            if (!intent.restore) {
              target = resolveCanvasNavigation(nextTopology, {
                canvasId: target.canvasId, pageId: intent.pageId, targetArtboardId: intent.artboardId,
              });
              setOpeningCameraTarget(target.artboardId || null);
            }
            opening.current = null;
          }
          if (currentScope.current.revision !== context.contentRevision) {
            for (const [id, scope] of optimisticThreads.current) {
              if (
                scope.workingCopyId !== workingCopyId ||
                scope.revision !== context.contentRevision
              )
                optimisticThreads.current.delete(id);
            }
          }
          currentScope.current = { workingCopyId, revision: context.contentRevision };
          setProject({
            projectId: context.projectId,
            workingCopyId,
            manifest: context.manifest,
            contentRevision: context.contentRevision,
            publication: context.publication,
            diagnostics: context.warnings ?? [],
          });
          setRenderRevision(context.contentRevision);
          setTopology(approvalOrder.merge(nextTopology, context.approvalSequences));
          if (context.components) setCatalog({ contentRevision: context.contentRevision, components: context.components });
          setOnline(true);
          setError("");
          setMissingDesignSystem(null);
          setRevisions((previous) =>
            previous.includes(context.contentRevision)
              ? previous
              : [context.contentRevision, ...previous].slice(0, 50),
          );
          selection.current = {
            artboardId: target.artboardId,
            canvasId: target.canvasId,
            pageId: !target.artboardId ? target.pageId : undefined,
          };
          setSelectedId(target.artboardId);
          setSelectedCanvasId(target.canvasId);
          setSelectionPage(target);
          return true;
        };
        const context = await loadTopology(client, workingCopyId, signal, (partial) => {
          if (initialized.current || !currentRequest() || (!partial.topology.artboards.length && partial.nextCursor)) return;
          applyContext(partial, false);
        }, selection.current.artboardId || undefined);
        if (!currentRequest()) return false;
        const linkedThread = opening.current?.threadId;
        if (!applyContext(context)) return true;
        await readComments(context.contentRevision, signal);
        if (linkedThread && currentRequest() && startNavigation === navigationVersion.current) await readThread(linkedThread);
        if (!currentRequest()) return false;
        initialized.current = true;
        return true;
      } catch (reason) {
        if (requestEpoch === epoch.current && !signal.aborted) {
          setError(errorMessage(reason));
          setMissingDesignSystem(missingDesignSystemDetails(reason));
          setOnline(false);
        }
        return false;
      }
    },
    [client, workingCopyId, approvalOrder, readComments, readThread, setTopology],
  );
  const refresh = useCallback(() => {
    setSystemAttempt((attempt) => attempt + 1);
    return refreshSession.current?.refresh() ?? Promise.resolve(false);
  }, []);

  const enqueueMutation = useWorkingCopyMutationQueue(workingCopyId, currentScope, refresh);
  const { visibleTopology, pendingArtboardEdits, editArtboardProperties } = useArtboardPropertyEdits({
    client, workingCopyId, topology, confirmedTopology, enqueueMutation, applyAppearanceUpdate, refresh,
  });

  useEffect(() => {
    epoch.current += 1;
    const requestEpoch = epoch.current;
    const session = createProjectRefresh(readProject);
    refreshSession.current = session;
    initialized.current = false;
    mutationVersion.current = 0;
    supersededRevisions.current.clear();
    setTopology(emptyTopology);
    setSelectionPage(null);
    setSystem(null);
    setCatalog(undefined);
    setSystemError("");
    optimisticThreads.current.clear();
    clearComments();
    setRevisions([]);
    setOpeningCameraTarget(undefined);
    const saved = copy?.uiState;
    const view = initialCanvasView(saved);
    const { artboardId, canvasId, pageId, restore } = view;
    opening.current = view;
    setAllPages(restore && saved?.pageId === "*");
    selection.current = { artboardId, canvasId, pageId: artboardId ? undefined : pageId };
    if (!artboardId && pageId) setSelectionPage({ artboardId, canvasId, pageId });
    setSelectedId(artboardId);
    setSelectedCanvasId(canvasId);
    setCamera(restore && saved ? saved.camera : initialCamera);
    setProject(opened);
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
      commentsController.current?.abort();
      if (refreshSession.current === session) refreshSession.current = null;
    };
  }, [workingCopyId, readProject, copy, opened, clearComments, setTopology]);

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
  useProjectSourceWatch({
    client, workingCopyId, currentScope, refresh, poll, setOnline, refreshComments, readThread, reviewRefreshTimer,
    applyApprovalUpdate, applyArtboardEdit, applyNameEdit, applyTransitionUpdate, applyAppearanceUpdate,
  });

  useEffect(() => {
    if (!initialized.current || !workingCopyId) return;
    const url = new URL(location.href);
    url.searchParams.set("workingCopyId", workingCopyId);
    if (selectedId) {
      url.searchParams.set("artboardId", selectedId);
      url.searchParams.delete("pageId");
    } else {
      url.searchParams.delete("artboardId");
      if (selectionPage && selectionPage.canvasId === selectedCanvasId && selectionPage.pageId) {
        url.searchParams.set("pageId", selectionPage.pageId);
      } else {
        url.searchParams.delete("pageId");
      }
    }
    if (selectedCanvasId) url.searchParams.set("canvasId", selectedCanvasId);
    else url.searchParams.delete("canvasId");
    history.replaceState({ helpraDesignUrl: url.href }, "", url);
  }, [busy, workingCopyId, selectedId, selectedCanvasId, selectionPage]);

  useEffect(() => {
    if (!initialized.current || !workingCopyId) return;
    const timer = setTimeout(() => {
      if (client.can("design_save_ui_state"))
        void client
          .operation(
            "design_save_ui_state",
            { workingCopyId, selectedIds: [selectedId, selectedCanvasId].filter(Boolean), camera, pageId: allPages ? "*" : selectionPage?.pageId },
            jsonSchema,
          )
          .catch(() => setOnline(false));
    }, 350);
    return () => clearTimeout(timer);
  }, [busy, client, workingCopyId, selectedId, selectedCanvasId, camera, allPages, selectionPage?.pageId]);

  return {
    project,
    renderRevision: renderRevision || project?.contentRevision || "",
    topology: visibleTopology,
    enqueueMutation, pendingArtboardEdits, editArtboardProperties,
    system: system?.contentRevision === project?.contentRevision ? system : null,
    setSystemActive,
    components: catalog && catalog.contentRevision === project?.contentRevision ? catalog.components : [],
    comments,
    selectedId,
    openingCameraTarget,
    allPages,
    setAllPages: changeAllPages,
    clearArtboardSelection,
    selectArtboardSelection,
    setSelectedId: setSelectedArtboardId,
    selectedCanvasId,
    setSelectedCanvasId: setSelectedCanvas,
    selectedPageId: selectionPage?.artboardId === selectedId && selectionPage.canvasId === selectedCanvasId ? selectionPage.pageId : "",
    camera,
    setCamera,
    error: [error, commentsError, systemActive ? systemError : ""].filter(Boolean).join(" "),
    missingDesignSystem,
    busy,
    online,
    revisions,
    refresh,
    pendingArtboardId, setPendingArtboardId, applyArtboardPatch, applyArtboardEdit,
    applyApprovalUpdate,
    applyTransitionUpdate,
    rename,
    refreshComments,
    loadMoreComments,
  };
}
