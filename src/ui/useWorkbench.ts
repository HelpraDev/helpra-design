import { nodeAnchor } from "./commentState.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Anchor, Thread } from "../contracts/review.js";
import type { ChangeScope, Rect } from "../contracts/common.js";
import type { DomNode, PreviewMode } from "../contracts/render.js";
import type { DesignClient } from "./api.js";
import type { OpenProject, Panel } from "./models.js";
import type { useProject } from "./useProject.js";
import { useCanvasRenders } from "./useCanvasRenders.js";
import type { PreviewContext, SelectRequest } from "./Preview.js";
import { useInspection } from "./useInspection.js";
import { canvasForArtboard, layoutCanvas } from "./scene.js";
import { resolveCanvasNavigation, type CanvasNavigationIntent } from "./canvasNavigation.js";
import { matchRepeatNode, type RepeatOccurrence } from "./structuralRepeats.js";
import type { LiveTree } from "./useLiveInspection.js";
import type { SelectionTransitionMeta } from "./transitions/transitionUtils.js";

interface CommentPlacement {
  point: NonNullable<PreviewContext["commentPoint"]>;
  scroll: PreviewContext["scroll"];
}

function commentPlacement(context: PreviewContext): CommentPlacement | undefined {
  return context.commentPoint ? { point: context.commentPoint, scroll: context.scroll } : undefined;
}

export function useWorkbench(
  client: DesignClient,
  project: OpenProject,
  state: ReturnType<typeof useProject>,
  liveTree: LiveTree | null,
  onPageFocus: (artboardId: string | null, instant?: boolean) => void,
) {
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
  const activeThreadItem = threadId
    ? state.comments?.threads.find(({ thread }) => thread.id === threadId)
    : undefined;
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
        (!state.selectedId ? canvasPages[0]?.id : undefined) ??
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
    client, project, scene, state.selectedId, state.camera, true,
    state.renderRevision, state.pendingArtboardId, state.pendingArtboardEdits,
  );
  const inspected = useInspection(
    client,
    project.workingCopyId,
    current.record,
    mode === "comment" && !node?.nodeId && !node?.componentId ? null : node,
    setScope,
    // Anonymous comment targets are regions; source mapping is not needed to save them.
    mode !== "comment" || Boolean(node?.nodeId),
    mode === "comment" ? placement?.scroll ?? scroll : undefined,
  );
  useEffect(() => {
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
        state.setAllPages(false);
        state.selectArtboardSelection(threadArtboardId, canvasId, pageId);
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
  function navigateCanvas(intent: CanvasNavigationIntent) {
    const target = resolveCanvasNavigation(state.topology, intent);
    closeComment();
    state.setAllPages(false);
    state.selectArtboardSelection(target.artboardId, target.canvasId, target.pageId);
    onPageFocus(target.artboardId || null, true);
  }
  function selectPage(id: string) {
    if (!id) {
      closeComment();
      state.setAllPages(true);
      return;
    }
    navigateCanvas({ canvasId: state.selectedCanvasId, pageId: id });
  }
  function selectCanvas(id: string) {
    if (id !== state.selectedCanvasId) navigateCanvas({ canvasId: id });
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
    const mounted = current.frames.get(record.artboardId)?.record;
    // A frame can be rendered at a newer source revision than its neighbours.
    if (mounted?.renderId !== record.renderId || mounted.channelId !== record.channelId) return false;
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
      }, context);
    }
    const sameDraftNode = placement && !context.commentPoint && value?.nodeId &&
      value.nodeId === node?.nodeId && value.instanceId === node.instanceId &&
      selection.current?.artboardId === context.record.artboardId &&
      selection.current.renderId === context.record.renderId;
    if (sameDraftNode) return true;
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
    selectNode(value, context.record.artboardId, commentPlacement(context));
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
  function chooseRegion(value: Rect, context: PreviewContext) {
    if (!activatePreview(context)) return false;
    setScope({ kind: "artboard", artboardId: context.record.artboardId });
    const url = new URL(location.href);
    url.searchParams.delete("nodeId");
    url.searchParams.delete("instanceId");
    url.searchParams.delete("threadId");
    history.replaceState(null, "", url);
    setRegion(value);
    setPlacement(commentPlacement(context));
    setNode(null);
    setThreadId("");
    setRegionMode(false);
    return true;
  }
  function chooseThread(thread: Thread | null) {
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
    suppressThreadNavigation.current = false;
    if (thread && effectiveTarget) {
      state.setSelectedId(effectiveTarget.artboardId);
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
  function clearCanvasSelection() {
    pendingRepeat.current = null;
    closeComment(Boolean(threadId));
    state.clearArtboardSelection(selectedPageId);
  }
  const changeMode = useCallback((value: PreviewMode, openPanel = inspectorOpen) => {
    setMode(value);
    setPanMode(false);
    setRegionMode(false);
    if (value === "view") setInspectorOpen(false);
    if (value !== "view") {
      setPanel(value === "comment" ? "comments" : "inspect");
      setInspectorOpen(openPanel);
    }
  }, [inspectorOpen]);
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
  if (target && placement)
    target = { ...target, hints: { ...target.hints, relativePoint: placement.point } };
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
