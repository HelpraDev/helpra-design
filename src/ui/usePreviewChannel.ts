import { browserUuid } from '../shared/browser-uuid.js';
import type { Rect } from "../contracts/common.js";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { MARQUEE_DRAG_SLOP, type DomNode, type PreviewEvent } from "../contracts/render.js";
import { createPreviewBridge } from "../render/bridge-client.js";
import { LazyTreeSession } from "./lazyTreeSession.js";
import { PreviewMarkerRects } from "./previewMarkerRects.js";
import { PreviewInspection } from "./previewInspection.js";
import { setPreviewHover } from "./previewHover.js";
import type { PreviewContext, PreviewProps, PreviewReadiness } from "./previewProps.js";
import { isPreviewFailureDiagnostic, isPreviewNoticeDiagnostic } from "./previewRecord.js";
import { createPreviewSdkHandshake, previewNavigationTimeoutMs } from "./previewSdkHandshake.js";
import { publicSandbox } from "./publicSandbox.js";

type Bridge = ReturnType<typeof createPreviewBridge>;
type Command = Parameters<Bridge["send"]>[0];
const bufferedEvents: ReadonlySet<PreviewEvent["type"]> = new Set([
  "document-prepared", "ready", "inspection-ready", "lazy-tree-enabled", "interaction-state",
  "preview-loading", "preview-status",
]);

interface PendingPick {
  id: string;
  scroll: PreviewContext["scroll"];
  point: NonNullable<PreviewContext["commentPoint"]>;
  timeout?: number;
}

/** Owns one mounted document's bridge, tree negotiation and on-demand inspection queries. */
export function usePreviewChannel(props: PreviewProps, iframe: RefObject<HTMLIFrameElement | null>) {
  const { record, active, mode, keepPendingCommentPick, selected, selectRequest, live, treeWanted = false, clearSerial = 0 } = props;
  const marqueeEnabled = Boolean(props.onMarquee);
  const latest = useRef(props);
  latest.current = props;
  const bridge = useRef<Bridge | null>(null);
  const session = useRef(new LazyTreeSession());
  const inspection = useRef<PreviewInspection | null>(null);
  const pendingPick = useRef<PendingPick | null>(null);
  const documentReady = useRef(false);
  const [markers] = useState(() => new PreviewMarkerRects());
  const markerUpdate = useRef<number | undefined>(undefined);
  const refreshMarkers = () => markers.refresh((requestId, node) => send({ type: "query-rect", payload: { requestId, ...node } }));
  const rectQuery = useRef<{ id: string; refresh: () => void; receive: (rect?: Rect) => void } | null>(null);
  const tree = useRef<DomNode[]>([]);
  const scroll = useRef({ x: 0, y: 0 });
  const hovered = useRef<string | null>(null);
  const lastClearSerial = useRef(clearSerial);
  const [ready, setReady] = useState(false);
  const [handshake] = useState(createPreviewSdkHandshake);
  function showReadiness(readiness: PreviewReadiness) {
    if (!latest.current.onReadiness) return;
    setReady(readiness.status !== "loading");
    latest.current.onReadiness(readiness);
  }
  function invalidateReadiness() {
    documentReady.current = false;
    if (latest.current.record.displayLeaseKey) queryCurrentDocument(previewNavigationTimeoutMs);
    else { handshake.reset(); showReadiness({ status: "loading" }); }
  }
  function queryCurrentDocument(timeout?: number) {
    if (!latest.current.onReadiness && (!latest.current.record.displayLeaseKey || documentReady.current)) return;
    const failure = latest.current.record.diagnostics.find(isPreviewFailureDiagnostic);
    if (failure) {
      handshake.reset();
      showReadiness({ status: "error", message: failure.message });
      return;
    }
    handshake.query(requestId => send({ type: "query-preview-status", payload: { requestId } }),
      showReadiness, latest.current.onNavigationFailure, timeout);
  }
  const reportLoad = () => {
    const element = iframe.current;
    if (!element || !latest.current.record.previewUrl || element.getAttribute("src") !== latest.current.record.previewUrl)
      return;
    queryCurrentDocument();
    initialize();
  };
  const reportError = () => {
    handshake.reset();
    showReadiness({ status: "error" });
  };

  const send = (command: Command | null) => {
    if (command) bridge.current?.send(command);
  };
  // Comment gestures and marker geometry are independent of full inspector snapshots.
  const pull = () => send(session.current.request(Boolean(latest.current.treeWanted)));
  /** Handles, trees, selection and pending queries belong to one document. */
  const resetDocument = () => {
    setPreviewHover(iframe.current, false);
    if (documentReady.current) {
      const pick = pendingPick.current;
      if (pick?.timeout !== undefined) fallbackPick(pick);
      clearPick();
    }
    documentReady.current = false;
    markers.resetDocument();
    rectQuery.current = null;
    tree.current = [];
    hovered.current = null;
    inspection.current?.reset();
    if (latest.current.active) {
      latest.current.onTree([]);
      if (latest.current.selected) latest.current.onSelect(null, context());
    }
  };
  const refreshTree = () => {
    const demand = Boolean(latest.current.treeWanted);
    const legacy = session.current.legacyRefresh(demand);
    if (legacy) send(legacy);
    else pull();
  };
  const reportTree = () => {
    if (latest.current.active)
      latest.current.live?.sink.tree(record.renderId, session.current.status, {
        settled: session.current.settled,
        complete: session.current.complete,
      });
  };
  const context = (extra?: { selector?: string; declarativeTarget?: string; matchedTransitionId?: string }) => ({
    record,
    nodes: tree.current,
    markerRects: markers.rects,
    queryRect: documentReady.current ? queryRect : undefined,
    capture: documentReady.current ? bridge.current?.capture : undefined,
    scroll: scroll.current,
    revealCommentPoint: (point: NonNullable<PreviewContext["commentPoint"]>) => {
      send({ type: "reveal-comment-point", payload: point });
    },
    ...(extra?.selector ? { selector: extra.selector } : {}),
    ...(extra?.declarativeTarget ? { declarativeTarget: extra.declarativeTarget } : {}),
    ...(extra?.matchedTransitionId ? { matchedTransitionId: extra.matchedTransitionId } : {}),
  });
  function queryRect(nodeId: string, instanceId: string | undefined, receive: (rect?: Rect) => void) {
    const subscription = { id: "", receive, refresh() {
      subscription.id = browserUuid();
      send({ type: "query-rect", payload: { requestId: subscription.id, nodeId, ...(instanceId && { instanceId }) } });
    } };
    rectQuery.current = subscription;
    subscription.refresh();
    return () => { if (rectQuery.current === subscription) rectQuery.current = null; };
  }
  function sendSelection() {
    const request = latest.current.active && latest.current.selectRequest;
    if (!request) return;
    const current = session.current;
    if (current.lazy && request.domId && current.generation !== null)
      send({ type: "select-dom", payload: { domId: request.domId, generation: current.generation } });
    else if (request.nodeId)
      send({ type: "select", payload: { nodeId: request.nodeId, ...(request.instanceId ? { instanceId: request.instanceId } : {}) } });
  }
  function sendTransitions() {
    send({
      type: "set-transitions",
      payload: {
        transitions: [...(latest.current.transitions ?? [])],
        targets: latest.current.transitionTargets ?? {},
      },
    });
  }
  function sendPick() {
    const pick = pendingPick.current;
    if (pick) send({ type: "pick-comment", payload: { x: pick.point.x - pick.scroll.x, y: pick.point.y - pick.scroll.y, pickId: pick.id } });
  }
  function clearPick() {
    window.clearTimeout(pendingPick.current?.timeout);
    pendingPick.current = null;
  }
  function fallbackPick(pick: PendingPick) {
    window.clearTimeout(pick.timeout);
    pick.timeout = undefined;
    const current = latest.current;
    if (current.mode !== "comment" && !current.keepPendingCommentPick) return;
    // A missing DOM reply can still use the click as a region in the observed render.
    current.onSelect(null, { ...context(), scroll: pick.scroll, commentPoint: pick.point,
      commentPick: { id: pick.id, state: "fallback" } });
  }
  function requestPick(pick: Omit<PendingPick, "timeout">) {
    clearPick();
    const timeout = window.setTimeout(() => {
      const current = pendingPick.current;
      if (current?.id === pick.id) fallbackPick(current);
    }, 1500);
    pendingPick.current = { ...pick, timeout };
    sendPick();
  }
  function sendMode() {
    const { mode, onMarquee, onNavigateForward } = latest.current;
    send({ type: "mode", payload: { mode, ...(onMarquee && { marqueeDragSlop: MARQUEE_DRAG_SLOP }),
      ...(onNavigateForward && { fullscreenNavigation: true }) } });
  }
  function initialize() {
    send({ type: "enable-wheel-tracking", payload: {} });
    send({ type: "enable-pan-origin", payload: {} });
    sendMode();
    sendPick();
    refreshMarkers();
    sendTransitions();
    refreshTree();
    sendSelection();
  }
  function syncStyles() {
    const current = latest.current;
    inspection.current?.wantStyles(current.active && current.live?.stylesWanted ? (current.selected?.id ?? null) : null);
  }

  function clientPoint(payload: { clientX: number; clientY: number }) {
    // The host bounds exclude the extra pixels reserved for raster rounding.
    const bounds = iframe.current?.parentElement?.getBoundingClientRect();
    if (!bounds) return;
    const viewport = latest.current.viewport ?? record.viewport;
    return {
      x: bounds.left + payload.clientX * bounds.width / viewport.width,
      y: bounds.top + payload.clientY * bounds.height / viewport.height,
    };
  }

  function onEvent(event: PreviewEvent) {
    const current = latest.current;
    if ((current.layer === "staging" || current.layer === "outgoing") && !bufferedEvents.has(event.type)) return;
    const frame = inspection.current;
    switch (event.type) {
      case "preview-hover":
        setPreviewHover(iframe.current, event.payload);
        return;
      case "cancel-comment":
        if (iframe.current === document.activeElement) current.onEscape?.();
        return;
      case "inspection-ready":
        resetDocument();
        send(session.current.announce(event.payload.generation));
        sendMode();
        reportTree();
        // An SDK may start before or after iframe load. Revoke the previous result in both cases.
        queryCurrentDocument();
        return;
      case "preview-loading":
      case "preview-status": {
        const readiness = handshake.receive(event);
        if (!readiness) return;
        showReadiness(readiness);
        if (readiness.status === "ready") current.onNavigationReady?.(record.previewUrl);
        if (current.onReadiness && readiness.status === "ready" && documentReady.current) current.onDocumentReady?.(context());
        return;
      }
      case "lazy-tree-enabled":
        if (!session.current.acknowledge(event.payload)) return;
        reportTree();
        pull();
        syncStyles();
        return;
      case "rect":
        if (event.payload.requestId === rectQuery.current?.id) {
          rectQuery.current.receive(event.payload.status === "exact" ? event.payload.rect : undefined);
        } else if (markers.accept(event.payload.requestId, event.payload.status === "exact" ? event.payload.rect : undefined)) {
          markerUpdate.current ??= requestAnimationFrame(() => {
            markerUpdate.current = undefined;
            latest.current.onFrameState?.(context());
          });
        }
        return;
      case "tree-dirty":
        session.current.dirty(event.payload);
        rectQuery.current?.refresh();
        refreshMarkers();
        reportTree();
        frame?.onDirty(event.payload);
        pull();
        return;
      case "node-styles":
        frame?.onStyles(event.payload);
        return;
      case "spacing-hover":
        frame?.onSpacingHover(event.payload, current.active ? (current.selected?.id ?? null) : null, scroll.current);
        return;
      case "spacing":
        frame?.onSpacing(event.payload);
        return;
      case "navigate-artboard":
        current.onNavigate?.(record.artboardId, event.payload);
        return;
      case "navigate-back":
        current.onNavigateBack?.();
        return;
      case "navigate-forward":
        current.onNavigateForward?.();
        return;
      case "canvas-selection":
        if (current.mode === 'inspect' && !current.regionMode) current.onCanvasSelection?.(event.payload);
        return;
      case "preview-click":
        current.onPreviewClick?.();
        return;
      case "selection": {
        const selectionContext: PreviewContext = context({
          selector: event.payload.selector,
          declarativeTarget: event.payload.declarativeTarget,
          matchedTransitionId: event.payload.matchedTransitionId,
        });
        if (event.payload.pickId === "inline-text" && current.mode === "inspect") {
          const node = event.payload.node;
          if (!node || current.onSelect(node, selectionContext) === false) {
            send({ type: "highlight", payload: null });
            return;
          }
          refreshTree();
          return;
        }
        if (event.payload.pickId) {
          const pick = pendingPick.current;
          if (event.payload.pickId !== pick?.id || (current.mode !== "comment" && !current.keepPendingCommentPick)) return;
          clearPick();
          selectionContext.scroll = pick.scroll;
          selectionContext.commentPoint = pick.point;
          selectionContext.commentPick = { id: pick.id, state: "resolved" };
        }
        if (current.onSelect(event.payload.node, selectionContext) === false) {
          send({ type: "highlight", payload: null });
          return;
        }
        if (!selectionContext.commentPick) refreshTree();
        return;
      }
      case "tree":
        if (!session.current.acceptTree(event.payload)) {
          pull();
          return;
        }
        tree.current = event.payload.nodes;
        if (current.active) current.onTree(event.payload.nodes);
        current.onFrameState?.(context());
        reportTree();
        return;
      case "diagnostic":
        if (current.active && isPreviewNoticeDiagnostic(event.payload.code)) current.onDiagnostic(event.payload.message);
        return;
      case "pan":
        current.onPan(record.renderId, event.payload, event.payload.origin && clientPoint(event.payload.origin));
        return;
      case "marquee": {
        if (!current.onMarquee || current.mode !== "inspect" || current.regionMode) return;
        const point = clientPoint(event.payload);
        if (point) current.onMarquee(record.renderId, event.payload, point);
        return;
      }
      case "contextmenu": {
        const point = clientPoint(event.payload);
        if (!point) return;
        current.onContextMenu?.(record.artboardId, point, event.payload, (action, text, menuId) => {
          send({
            type: "edit-action",
            payload: {
              action,
              ...(text !== undefined ? { text } : {}),
              ...(menuId !== undefined ? { menuId } : {}),
            },
          });
        });
        return;
      }
      case "zoom-wheel":
      case "wheel": {
        if (event.type === "wheel" && current.mode === "view" && !event.payload.ctrlKey && !event.payload.metaKey) return;
        const point = clientPoint(event.payload);
        if (!point) return;
        // Chromium reports pixel wheel deltas in the iframe's CSS zoom units.
        const zoom = event.payload.deltaMode === 0 ? iframe.current?.currentCSSZoom || 1 : 1;
        const deltaY = event.payload.deltaY * zoom;
        const wheel = event.type === "wheel" ? { ...event.payload, deltaX: event.payload.deltaX * zoom }
          : { ...event.payload, ctrlKey: true, metaKey: false, deltaX: 0 };
        current.onWheel({ ...wheel, deltaY }, point, record.channelId);
        return;
      }
      case "document-prepared":
      case "ready":
        current.onNavigationReady?.(record.previewUrl);
        // A navigated document that did not announce returns to legacy push mode.
        if (event.type === "ready" && session.current.documentReady()) {
          resetDocument();
          reportTree();
        }
        if (current.onReadiness && !documentReady.current) queryCurrentDocument();
        documentReady.current = true;
        if (!current.onReadiness) {
          handshake.reset();
          setReady(true);
          current.onDocumentReady?.(context());
        }
        initialize();
    }
    if ((event.type === "ready" || event.type === "interaction-state") && event.payload.scroll) {
      scroll.current = event.payload.scroll;
      frame?.onScroll(event.payload.scroll);
      if (current.active) current.onScroll(event.payload.scroll);
      if (documentReady.current) current.onFrameState?.(context());
    }
  }

  useLayoutEffect(() => {
    const element = iframe.current;
    if (!element || !record.previewUrl) return;
    const initialError = record.diagnostics.find(isPreviewFailureDiagnostic);
    handshake.reset();
    documentReady.current = false;
    latest.current.onReadiness?.(
      initialError
        ? { status: "error", message: initialError.message }
        : { status: "loading" },
    );
    setReady(false);
    tree.current = [];
    scroll.current = { x: 0, y: 0 };
    hovered.current = null;
    // A remount starts fresh document state, even for a cached render.
    session.current = new LazyTreeSession();
    const frame = new PreviewInspection(record, session.current, (command) => send(command), () => latest.current.live?.sink);
    inspection.current = frame;
    bridge.current = createPreviewBridge(element, record, onEvent, publicSandbox,
      () => session.current.shouldReadTree(Boolean(latest.current.treeWanted)));
    // Install the bridge before the browser delivers this document's ready message.
    if (element.getAttribute("src") !== record.previewUrl) element.src = record.previewUrl;
    if (record.displayLeaseKey) queryCurrentDocument(previewNavigationTimeoutMs);
    // An explicit navigation can start before either document can notify the editor.
    const navigation = record.displayLeaseKey || latest.current.onReadiness ? new MutationObserver(invalidateReadiness) : null;
    navigation?.observe(element, { attributes: true, attributeFilter: ["src"] });
    return () => {
      navigation?.disconnect();
      setPreviewHover(element, false);
      handshake.reset();
      latest.current.onReadiness?.({ status: "loading" });
      // The DOM owns iframe removal. Clearing src here navigates the live
      // browsing context to about:blank and adds a joint history entry.
      clearPick();
      markers.resetDocument();
      if (markerUpdate.current !== undefined) cancelAnimationFrame(markerUpdate.current);
      markerUpdate.current = undefined;
      frame.clearSpacing();
      frame.wantStyles(null);
      inspection.current = null;
      bridge.current?.dispose();
      bridge.current = null;
      latest.current.onPanCancel(record.renderId);
    };
  }, [record.renderId, record.channelId, record.previewUrl]);
  useEffect(() => {
    if (mode !== "comment" && !keepPendingCommentPick) clearPick();
    sendMode();
  }, [mode, keepPendingCommentPick, marqueeEnabled]);
  const transitionsSignature = JSON.stringify([props.transitions ?? [], props.transitionTargets ?? {}]);
  useEffect(() => {
    if (ready) sendTransitions();
  }, [ready, transitionsSignature]);
  useEffect(() => {
    markers.configure(props.markerNodes);
    refreshMarkers();
  }, [props.markerNodes]);
  useEffect(() => {
    if (treeWanted) refreshTree();
  }, [treeWanted]);
  useEffect(() => {
    const canvasCleared = clearSerial !== lastClearSerial.current;
    lastClearSerial.current = clearSerial;
    // Clearing the canvas can detach a still-open draft. Its correlated pick may still complete.
    if (canvasCleared || !active || !selected) {
      hovered.current = null;
      send({ type: "highlight", payload: null });
    }
    inspection.current?.clearSpacing();
    if (active) {
      latest.current.onTree(tree.current);
      latest.current.onScroll(scroll.current);
      reportTree();
      refreshTree();
    }
  }, [active, selected?.id, clearSerial]);
  useEffect(syncStyles, [active, selected?.id, live?.stylesWanted]);
  useEffect(sendSelection, [selectRequest, active]);
  // Inspector tree hover highlights a DOM handle without changing selection.
  const hoverDomId = active ? (live?.hoverDomId ?? null) : null;
  useEffect(() => {
    const current = session.current;
    if (!current.lazy || current.generation === null || hovered.current === hoverDomId) return;
    hovered.current = hoverDomId;
    send({ type: "highlight-dom", payload: { domId: hoverDomId, generation: current.generation } });
  }, [hoverDomId]);
  useEffect(() => {
    if (!active) return;
    const release = (event: KeyboardEvent) => {
      if (event.key === "Alt") inspection.current?.clearSpacing();
    };
    const blur = () => inspection.current?.clearSpacing();
    window.addEventListener("keyup", release);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", blur);
    };
  }, [active]);
  return { ready, requestPick, clearPick, reportLoad, reportError, tree, scroll, context };
}
