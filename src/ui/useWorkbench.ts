import { browserUuid } from '../shared/browser-uuid.js';
import { nodeAnchor } from "./commentState.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope, Rect } from "../contracts/common.js";
import type { DomNode, PreviewMode } from "../contracts/render.js";
import type { Artboard } from "../contracts/project.js";
import type { DesignClient } from "./api.js";
import type { OpenProject, Panel } from "./models.js";
import type { useProject } from "./useProject.js";
import { useCanvasRenders } from "./useCanvasRenders.js";
import type { PreviewContext, SelectRequest } from "./Preview.js";
import { useInspection } from "./useInspection.js";
import { canvasForArtboard, layoutCanvas } from "./scene.js";
import type { CanvasNavigationIntent } from "./canvasNavigation.js";
import { useCanvasNavigationFocus } from "./useCanvasNavigationFocus.js";
import { matchRepeatNode, type RepeatOccurrence } from "./structuralRepeats.js";
import type { LiveTree } from "./useLiveInspection.js";
import type { SelectionTransitionMeta } from "./transitions/transitionUtils.js";
import type { ApprovalOverrides } from "./approvals/approvalUtils.js";
import { useCanvasSurface } from './external/canvas-surface.js';

interface CommentPlacement {
  id: string;
  record: PreviewContext["record"];
  target: Anchor;
  pick?: PreviewContext["commentPick"];
  regionScreenshot?: boolean;
  scroll: PreviewContext["scroll"];
}

export function commentPlacement(target: Anchor, context: Pick<PreviewContext, "record" | "scroll" | "commentPoint" | "commentPick">): CommentPlacement {
  return { id: context.commentPick?.id ?? browserUuid(), record: context.record, pick: context.commentPick, scroll: context.scroll, target: context.commentPoint
    ? { ...target, hints: { ...target.hints, relativePoint: context.commentPoint } } : target };
}

export function useWorkbench(
  client: DesignClient,
  project: OpenProject,
  state: ReturnType<typeof useProject>,
  liveTree: LiveTree | null,
  onPageFocus: (artboardId: string | null, instant?: boolean) => void,
  onNavigate: () => void,
  fullscreenArtboard?: Artboard,
) {
  const canvasNavigation = useCanvasNavigationFocus(state, onPageFocus);
  const { visible } = useCanvasSurface();
  const [mode, setMode] = useState<PreviewMode>("inspect");
  const [panel, setPanel] = useState<Panel>("inspect");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [panMode, setPanMode] = useState(false);
  const [regionMode, setRegionMode] = useState(false);
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const [node, setNode] = useState<DomNode | null>(null);
  const [selectionMeta, setSelectionMeta] = useState<SelectionTransitionMeta | null>(null);
  const [nodes, setNodes] = useState<DomNode[]>([]);
  const selection = useRef<{ artboardId: string; renderId: string } | null>(
    null,
  );
  const pendingRepeat = useRef<RepeatOccurrence | null>(null);
  const [region, setRegion] = useState<Rect | null>(null);
  const [placement, setPlacement] = useState<CommentPlacement>();
  const [scope, setScope] = useState<ChangeScope>({
    kind: "artboard",
    artboardId: state.selectedId,
  });
  const suppressThreadNavigation = useRef(false);
  const [threadId, setThreadId] = useState(
    new URLSearchParams(location.search).get("threadId") ?? "",
  );
  const visibleThreadId = useRef("");
  const { clearClosedThreadError, selectedThreadError } = state;
  useEffect(() => { clearClosedThreadError(threadId); }, [clearClosedThreadError, threadId]);
  const projectError = [state.error, selectedThreadError?.threadId === threadId && selectedThreadError.message].filter(Boolean).join(" ");
  const activeThreadItem = threadId
    ? state.comments?.threads.find(({ thread }) => thread.id === threadId)
    : undefined;
  const activeThreadIsClosed = Boolean(activeThreadItem && activeThreadItem.thread.status !== "open");
  const threadTarget = activeThreadItem
    ? activeThreadItem.anchorStatus.status === "exact"
      ? activeThreadItem.anchorStatus.anchor
      : activeThreadItem.thread.target
    : undefined;
  const { artboardId: threadArtboardId, nodeId: threadNodeId, instanceId: threadInstanceId } = threadTarget ?? {};
  const [selectRequest, setSelectRequest] = useState<SelectRequest>();
  const [notice, setNotice] = useState("");
  const selectedArtboard = state.topology.artboards.find(
    (item) => item.value.id === state.selectedId,
  )?.value;
  const canvasPages = state.topology.pages
    .map(({ value }) => value)
    .filter((item) => item.canvasId === state.selectedCanvasId)
    .toSorted((a, b) => a.order - b.order);
  const selectedPageId =
    state.allPages
      ? ""
      : (canvasPages.find((item) => item.id === (selectedArtboard?.pageId ?? state.selectedPageId))?.id ??
        (state.topologyStatus === "ready" && !state.selectedId ? canvasPages[0]?.id : undefined) ??
        "");
  const page = canvasPages.find((item) => item.id === selectedPageId);
  const artboard =
    selectedPageId && selectedArtboard?.pageId !== selectedPageId
      ? undefined
      : selectedArtboard;
  const canvas = state.topology.canvases.find(
    (item) => item.value.id === state.selectedCanvasId,
  )?.value;
  const scene = useMemo(
    () => !state.allPages && !selectedPageId
      ? { canvasId: state.selectedCanvasId, frames: [], groups: [], bounds: null }
      : layoutCanvas(state.topology, state.selectedCanvasId, selectedPageId),
    [state.topology, state.selectedCanvasId, selectedPageId, state.allPages],
  );
  const current = useCanvasRenders(
    client, project, scene, state.selectedId, state.cameraStore, visible,
    state.renderRevision, state.sourceChanges, state.pendingArtboardId, state.pendingArtboardEdits,
    fullscreenArtboard,
  );
  const inspected = useInspection(
    client,
    project.workingCopyId,
    placement?.record ?? current.record,
    mode === "comment" && !node?.nodeId && !node?.componentId ? null : node,
    setScope,
    // Anonymous comment targets are regions; source mapping is not needed to save them.
    mode !== "comment" || Boolean(node?.nodeId),
    mode === "comment" ? placement?.scroll ?? scroll : undefined,
  );
  useEffect(() => {
    if (placement && mode === "comment") return;
    if (
      selection.current?.artboardId === state.selectedId &&
      selection.current.renderId === current.record?.renderId
    )
      return;
    selection.current = null;
    setScroll({ x: 0, y: 0 });
    setNode(null);
    setSelectionMeta(null);
    setNodes([]);
    setRegion(null);
    setPlacement(undefined);
    if (state.selectedId) setScope({ kind: "artboard", artboardId: state.selectedId });
  }, [state.selectedId, current.record?.renderId]);
  useEffect(() => {
    if (placement && mode === "comment") return;
    // An inactive frame can become selected from a gesture that already selected its node.
    if (selection.current?.artboardId === state.selectedId &&
      selection.current.renderId === current.record?.renderId) return;
    const params = new URLSearchParams(location.search);
    const id = params.get("nodeId");
    if (id && current.record)
      setSelectRequest({
        nodeId: id,
        ...(params.get("instanceId")
          ? { instanceId: params.get("instanceId") ?? undefined }
          : {}),
        serial: Date.now(),
      });
  }, [current.record?.renderId]);
  // Replies update the discussion without taking the user back from the inspector.
  useEffect(() => {
    if (threadArtboardId && !suppressThreadNavigation.current) {
      setPanel("comments");
      setMode("comment");
      setPanMode(false);
      setRegionMode(false);
      const canvasId = canvasForArtboard(state.topology, threadArtboardId);
      const pageId = state.topology.artboards.find(({ value }) => value.id === threadArtboardId)?.value.pageId;
      if (canvasId && pageId) {
        canvasNavigation.cancel();
        state.setAllPages(false);
        state.selectArtboardSelection(threadArtboardId, canvasId, pageId, { leavingAllPages: state.allPages, followingThreadId: threadId });
      }
      if (threadNodeId)
        setSelectRequest({
          nodeId: threadNodeId,
          ...(threadInstanceId ? { instanceId: threadInstanceId } : {}),
          serial: Date.now(),
        });
      else setSelectRequest(undefined);
    }
  }, [threadId, threadArtboardId, threadNodeId, threadInstanceId]);
  function selectArtboard(id: string) {
    canvasNavigation.cancel();
    onNavigate();
    selection.current = null;
    pendingRepeat.current = null;
    closeComment();
    setScope({ kind: "artboard", artboardId: id });
    const nextPageId = state.topology.artboards.find(
      ({ value }) => value.id === id,
    )?.value.pageId;
    const nextCanvasId = canvasForArtboard(state.topology, id);
    if (nextCanvasId !== state.selectedCanvasId) state.setAllPages(false);
    state.selectArtboardSelection(id, nextCanvasId, nextPageId);
  }
  function navigateCanvas(intent: CanvasNavigationIntent, approvals: ApprovalOverrides) {
    onNavigate();
    closeComment();
    canvasNavigation.navigate(intent, approvals);
  }
  function selectPage(id: string, approvals: ApprovalOverrides) {
    if (!id) {
      canvasNavigation.cancel();
      onNavigate();
      closeComment();
      state.setAllPages(true);
      return;
    }
    navigateCanvas({ canvasId: state.selectedCanvasId, pageId: id }, approvals);
  }
  function selectCanvas(id: string, approvals: ApprovalOverrides) {
    if (id !== state.selectedCanvasId) navigateCanvas({ canvasId: id }, approvals);
  }
  function selectNode(value: DomNode | null, artboardId = state.selectedId, comment?: CommentPlacement) {
    setNode(value);
    setRegion(null);
    setPlacement(comment);
    setScope({ kind: "artboard", artboardId });
    const activeItem = state.comments?.threads.find(
      (item) => item.thread.id === threadId,
    );
    const activeTarget = activeItem
      ? activeItem.anchorStatus.status === "exact"
        ? activeItem.anchorStatus.anchor
        : activeItem.thread.target
      : undefined;
    const keepThread =
      !comment && activeTarget &&
      activeTarget.kind === "node" &&
      value?.nodeId &&
      activeTarget.artboardId === artboardId &&
      activeTarget.nodeId === value.nodeId &&
      activeTarget.instanceId === value?.instanceId;
    if (!keepThread) setThreadId("");
    const url = new URL(location.href);
    if (!keepThread) url.searchParams.delete("threadId");
    if (value?.nodeId) url.searchParams.set("nodeId", value.nodeId);
    else url.searchParams.delete("nodeId");
    if (value?.instanceId) url.searchParams.set("instanceId", value.instanceId);
    else url.searchParams.delete("instanceId");
    history.replaceState(null, "", url);
  }
  function activatePreview(context: PreviewContext) {
    const { record } = context;
    // The presented preview can finish a gesture while its replacement is still staged.
    if (record.workingCopyId !== project.workingCopyId || record.projectId !== project.projectId ||
      !current.frames.get(record.artboardId)?.record) return false;
    if (record.artboardId !== state.selectedId)
      selectArtboard(record.artboardId);
    selection.current = {
      artboardId: record.artboardId,
      renderId: record.renderId,
    };
    setSelectRequest(undefined);
    setScroll(context.scroll);
    setNodes(context.nodes);
    return true;
  }
  function selectPreviewNode(value: DomNode | null, context: PreviewContext): boolean {
    if (context.commentPoint && !value?.nodeId) {
      const { scroll, record: { viewport }, commentPoint: point } = context;
      return chooseRegion({
        x: Math.min(point.x, scroll.x + viewport.width - 1),
        y: Math.min(point.y, scroll.y + viewport.height - 1),
        width: 1,
        height: 1,
      }, context, false);
    }
    if (placement && mode === "comment" && !context.commentPoint) return false;
    if (!activatePreview(context)) return false;
    setSelectionMeta(
      value
        ? {
            ...(context.selector ? { selector: context.selector } : {}),
            ...(context.declarativeTarget ? { declarativeTarget: context.declarativeTarget } : {}),
            ...(context.matchedTransitionId ? { matchedTransitionId: context.matchedTransitionId } : {}),
          }
        : null,
    );
    const { projectId, artboardId } = context.record;
    selectNode(value, artboardId, value && context.commentPoint
      ? commentPlacement(nodeAnchor(projectId, artboardId, value), context) : undefined);
    return true;
  }
  function chooseNode(value: DomNode) {
    selectNode(value);
    // Negotiated mounts select anonymous rows by their stable DOM handle.
    setSelectRequest({
      ...(value.nodeId ? { nodeId: value.nodeId } : {}),
      ...(value.nodeId && value.instanceId ? { instanceId: value.instanceId } : {}),
      domId: value.id,
      serial: Date.now(),
    });
  }
  const treeSettled = Boolean(
    current.record && liveTree?.renderId === current.record.renderId && liveTree.settled,
  );
  /** Selects an artboard and targets the matching authored or anonymous node once its complete tree is live. */
  function targetNode(occurrence: RepeatOccurrence) {
    pendingRepeat.current = null;
    if (occurrence.artboardId !== state.selectedId) selectArtboard(occurrence.artboardId);
    setInspectorOpen(true);
    setPanel("inspect");
    if (occurrence.designId) {
      setSelectRequest({ nodeId: occurrence.designId, serial: Date.now() });
      const url = new URL(location.href);
      url.searchParams.set("nodeId", occurrence.designId);
      history.replaceState(null, "", url);
      return;
    }
    if (occurrence.artboardId === state.selectedId && treeSettled) {
      if (!liveTree?.complete) return;
      const matched = matchRepeatNode(nodes, occurrence, { treeTruncated: false });
      if (matched) chooseNode(matched);
      return;
    }
    pendingRepeat.current = occurrence;
  }
  useEffect(() => {
    const pending = pendingRepeat.current;
    if (!pending || artboard?.id !== pending.artboardId || !treeSettled) return;
    pendingRepeat.current = null;
    if (!liveTree?.complete) return;
    const matched = matchRepeatNode(nodes, pending, { treeTruncated: false });
    if (matched) chooseNode(matched);
  }, [artboard?.id, treeSettled, liveTree?.complete, nodes]);
  function chooseRegion(value: Rect, context: PreviewContext, dragged = true) {
    if (!activatePreview(context)) return false;
    setScope({ kind: "artboard", artboardId: context.record.artboardId });
    const url = new URL(location.href);
    url.searchParams.delete("nodeId");
    url.searchParams.delete("instanceId");
    url.searchParams.delete("threadId");
    if (url.href !== location.href) history.replaceState(null, "", url);
    setRegion(value);
    const { projectId, artboardId } = context.record;
    setPlacement({ ...commentPlacement({ projectId, artboardId, kind: "region", rect: value }, context),
      regionScreenshot: dragged && (value.width > 1 || value.height > 1) });
    setNode(null);
    setThreadId("");
    setRegionMode(false);
    return true;
  }
  function chooseThread(thread: Thread | null, { preserveCanvas = false } = {}) {
    const matchedItem = thread
      ? state.comments?.threads.find((entry) => entry.thread.id === thread.id)
      : undefined;
    const effectiveTarget = matchedItem
      ? matchedItem.anchorStatus.status === "exact"
        ? matchedItem.anchorStatus.anchor
        : matchedItem.thread.target
      : thread?.target;
    if (thread && thread.id === threadId && effectiveTarget?.nodeId)
      setSelectRequest({
        nodeId: effectiveTarget.nodeId,
        ...(effectiveTarget.instanceId ? { instanceId: effectiveTarget.instanceId } : {}),
        serial: Date.now(),
      });
    suppressThreadNavigation.current = preserveCanvas;
    if (thread && effectiveTarget) {
      if (preserveCanvas) {
        setMode("comment");
        setPanMode(false);
        setRegionMode(false);
        setSelectRequest(undefined);
      } else {
        canvasNavigation.cancel();
        state.setSelectedId(effectiveTarget.artboardId);
      }
      setNode(null);
      setRegion(null);
      setPlacement(undefined);
    }
    setThreadId(thread?.id ?? "");
    const url = new URL(location.href);
    if (thread) url.searchParams.set("threadId", thread.id);
    else url.searchParams.delete("threadId");
    history.replaceState(null, "", url);
  }
  const closeComment = useCallback((keepThread = false) => {
    suppressThreadNavigation.current = keepThread;
    if (!keepThread) setThreadId("");
    setNode(null);
    setSelectionMeta(null);
    setRegion(null);
    setPlacement(undefined);
    setSelectRequest(undefined);
    const url = new URL(location.href);
    for (const key of ["nodeId", "instanceId"])
      url.searchParams.delete(key);
    if (!keepThread) url.searchParams.delete("threadId");
    history.replaceState(null, "", url);
  }, []);
  useLayoutEffect(() => {
    if (activeThreadItem) visibleThreadId.current = threadId;
    else if (threadId && (state.deletedCommentIds.has(threadId) || (state.commentListComplete && visibleThreadId.current === threadId))) {
      visibleThreadId.current = "";
      closeComment();
    }
  }, [threadId, activeThreadItem, state.commentListComplete, state.deletedCommentIds, closeComment]);
  function clearCanvasSelection(dismissThread = false) {
    canvasNavigation.cancel();
    pendingRepeat.current = null;
    closeComment(!dismissThread && Boolean(threadId) && !activeThreadIsClosed);
    state.clearArtboardSelection(selectedPageId);
  }
  let target: Anchor | null = null;
  if (artboard && node)
    target = nodeAnchor(project.projectId, artboard.id, node);
  if (artboard && region)
    target = {
      projectId: project.projectId,
      artboardId: artboard.id,
      kind: "region",
      rect: region,
    };
  if (placement) target = placement.target;
  const changeMode = useCallback((value: PreviewMode, openPanel = inspectorOpen) => {
    if (value === "comment" && !placement && target && current.record) {
      setPlacement(commentPlacement(target, { record: current.record, scroll }));
    } else if (value !== "comment") setPlacement(undefined);
    setMode(value);
    setPanMode(false);
    setRegionMode(false);
    if (value === "view") setInspectorOpen(false);
    if (value !== "view") {
      setPanel(value === "comment" ? "comments" : "inspect");
      setInspectorOpen(openPanel);
    }
  }, [inspectorOpen, placement, target, current.record, scroll]);
  return {
    mode,
    setMode,
    panel,
    setPanel,
    sidebarOpen,
    setSidebarOpen,
    inspectorOpen,
    setInspectorOpen,
    panMode,
    setPanMode,
    regionMode,
    setRegionMode,
    draftObservation: placement?.record,
    draftId: placement?.id,
    regionScreenshot: placement?.regionScreenshot,
    commentPick: placement?.pick,
    commentScroll: placement?.scroll ?? scroll,
    setScroll,
    node,
    selectionMeta,
    nodes,
    setNodes,
    region,
    scope,
    setScope,
    threadId,
    activeThreadPresent: Boolean(activeThreadItem),
    projectError,
    activeThreadIsClosed,
    threadArtboardId,
    selectRequest,
    notice,
    setNotice,
    artboard,
    page,
    canvas,
    scene,
    selectedPageId,
    selectPage,
    current,
    inspected,
    selectArtboard,
    selectCanvas,
    selectNode,
    selectPreviewNode,
    chooseNode,
    targetNode,
    chooseRegion,
    updateRegion: setRegion,
    closeComment,
    clearCanvasSelection,
    chooseThread,
    changeMode,
    target,
  };
}
