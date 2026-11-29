import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { DomNode, PreviewEvent } from "../contracts/render.js";
import { createPreviewBridge } from "../render/bridge-client.js";
import { LazyTreeSession } from "./lazyTreeSession.js";
import { PreviewInspection } from "./previewInspection.js";
import type { PreviewContext, PreviewProps, PreviewReadiness } from "./previewProps.js";
import { publicSandbox } from "./publicSandbox.js";

type Bridge = ReturnType<typeof createPreviewBridge>;
type Command = Parameters<Bridge["send"]>[0];
const SDK_HANDSHAKE_TIMEOUT_MS = 1500;

export function isPreviewFailureDiagnostic(diagnostic: {
  code: string;
  severity: "warning" | "error";
}): boolean {
  return (
    diagnostic.severity === "error" ||
    diagnostic.code === "preview_script_error" ||
    /(?:^|_)(?:script_error|runtime_error|unhandled_rejection|render_error|load_error|failed)$/.test(
      diagnostic.code,
    )
  );
}

/** Owns one mounted document's bridge, tree negotiation and on-demand inspection queries. */
export function usePreviewChannel(props: PreviewProps, iframe: RefObject<HTMLIFrameElement | null>) {
  const { record, active, mode, selected, selectRequest, live, treeWanted = false, clearSerial = 0 } = props;
  const latest = useRef(props);
  latest.current = props;
  const bridge = useRef<Bridge | null>(null);
  const session = useRef(new LazyTreeSession());
  const inspection = useRef<PreviewInspection | null>(null);
  const pendingPick = useRef<{ id: string; scroll: PreviewContext["scroll"]; point: NonNullable<PreviewContext["commentPoint"]> } | null>(null);
  const tree = useRef<DomNode[]>([]);
  const scroll = useRef({ x: 0, y: 0 });
  const hovered = useRef<string | null>(null);
  const lastClearSerial = useRef(clearSerial);
  const [ready, setReady] = useState(false);
  const loadRequestId = useRef<string | null>(null);
  const handshakeTimer = useRef<number | undefined>(undefined);
  function resetLoad() {
    window.clearTimeout(handshakeTimer.current);
    loadRequestId.current = null;
  }
  function showReadiness(readiness: PreviewReadiness) {
    if (!latest.current.onReadiness) return;
    setReady(readiness.status !== "loading");
    latest.current.onReadiness(readiness);
  }
  function invalidateReadiness() {
    resetLoad();
    showReadiness({ status: "loading" });
  }
  function queryCurrentDocument() {
    if (!latest.current.onReadiness) return;
    resetLoad();
    const failure = latest.current.record.diagnostics.find(isPreviewFailureDiagnostic);
    if (failure) {
      showReadiness({ status: "error", message: failure.message });
      return;
    }
    const requestId = crypto.randomUUID();
    loadRequestId.current = requestId;
    showReadiness({ status: "loading" });
    handshakeTimer.current = window.setTimeout(() => {
      if (loadRequestId.current === requestId) showReadiness({ status: "error", message: "Preview failed to initialize." });
    }, SDK_HANDSHAKE_TIMEOUT_MS);
    send({ type: "query-preview-status", payload: { requestId } });
  }
  const reportLoad = () => {
    const element = iframe.current;
    if (!element || !latest.current.record.previewUrl || element.getAttribute("src") !== latest.current.record.previewUrl)
      return;
    queryCurrentDocument();
    initialize();
  };
  const reportError = () => {
    resetLoad();
    showReadiness({ status: "error" });
  };

  const send = (command: Command | null) => {
    if (command) bridge.current?.send(command);
  };
  // Only an explicit consumer (open inspector, comment markers, region work) walks the tree.
  const pull = () => send(session.current.request(Boolean(latest.current.treeWanted)));
  /** Handles, trees, selection and pending queries belong to one document. */
  const resetDocument = () => {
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
    scroll: scroll.current,
    revealCommentPoint: (point: NonNullable<PreviewContext["commentPoint"]>) => {
      send({ type: "reveal-comment-point", payload: point });
    },
    ...(extra?.selector ? { selector: extra.selector } : {}),
    ...(extra?.declarativeTarget ? { declarativeTarget: extra.declarativeTarget } : {}),
    ...(extra?.matchedTransitionId ? { matchedTransitionId: extra.matchedTransitionId } : {}),
  });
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
  function initialize() {
    send({ type: "mode", payload: { mode: latest.current.mode } });
    sendTransitions();
    refreshTree();
    sendSelection();
  }
  function syncStyles() {
    const current = latest.current;
    inspection.current?.wantStyles(current.active && current.live?.stylesWanted ? (current.selected?.id ?? null) : null);
  }

  function onEvent(event: PreviewEvent) {
    const current = latest.current;
    const frame = inspection.current;
    switch (event.type) {
      case "cancel-comment":
        current.onEscape?.();
        return;
      case "inspection-ready":
        resetDocument();
        send(session.current.announce(event.payload.generation));
        reportTree();
        // An SDK may start before or after iframe load. Revoke the previous result in both cases.
        queryCurrentDocument();
        return;
      case "preview-loading":
        if (event.payload.requestId === loadRequestId.current) invalidateReadiness();
        return;
      case "preview-status": {
        if (event.payload.requestId !== loadRequestId.current) return;
        window.clearTimeout(handshakeTimer.current);
        const { error } = event.payload;
        showReadiness(error === null ? { status: "ready" } : { status: "error", message: error });
        return;
      }
      case "lazy-tree-enabled":
        if (!session.current.acknowledge(event.payload)) return;
        reportTree();
        pull();
        syncStyles();
        return;
      case "tree-dirty":
        session.current.dirty(event.payload);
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
          if (current.mode !== "comment" || event.payload.pickId !== pick?.id) return;
          pendingPick.current = null;
          selectionContext.scroll = pick.scroll;
          selectionContext.commentPoint = pick.point;
        }
        if (current.onSelect(event.payload.node, selectionContext) === false) {
          send({ type: "highlight", payload: null });
          return;
        }
        refreshTree();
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
        if (current.active) current.onDiagnostic(event.payload.message);
        return;
      case "pan":
        current.onPan(record.renderId, event.payload);
        return;
      case "contextmenu": {
        const element = iframe.current;
        if (!element) return;
        const bounds = element.getBoundingClientRect();
        const viewport = current.viewport ?? record.viewport;
        const point = {
          x: bounds.left + (event.payload.clientX * bounds.width) / viewport.width,
          y: bounds.top + (event.payload.clientY * bounds.height) / viewport.height,
        };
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
        const element = iframe.current;
        if (!element) return;
        const bounds = element.getBoundingClientRect();
        const viewport = current.viewport ?? record.viewport;
        const point = {
          x: bounds.left + (event.payload.clientX * bounds.width) / viewport.width,
          y: bounds.top + (event.payload.clientY * bounds.height) / viewport.height,
        };
        if (event.type === "wheel") current.onWheel(event.payload, point);
        else current.onZoomWheel(event.payload, point);
        return;
      }
      case "ready":
        // A navigated document that did not announce returns to legacy push mode.
        if (session.current.documentReady()) {
          resetDocument();
          reportTree();
        }
        if (!current.onReadiness) setReady(true);
        initialize();
    }
    if ((event.type === "ready" || event.type === "interaction-state") && event.payload.scroll) {
      scroll.current = event.payload.scroll;
      frame?.onScroll(event.payload.scroll);
      if (current.active) current.onScroll(event.payload.scroll);
      current.onFrameState?.(context());
    }
  }

  useLayoutEffect(() => {
    const element = iframe.current;
    if (!element || !record.previewUrl) return;
    const initialError = record.diagnostics.find(isPreviewFailureDiagnostic);
    resetLoad();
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
    bridge.current = createPreviewBridge(element, record, onEvent, publicSandbox);
    // Install the bridge before the browser delivers this document's ready message.
    if (element.getAttribute("src") !== record.previewUrl) element.src = record.previewUrl;
    // An explicit navigation can start before either document can notify the editor.
    const navigation = latest.current.onReadiness ? new MutationObserver(invalidateReadiness) : null;
    navigation?.observe(element, { attributes: true, attributeFilter: ["src"] });
    return () => {
      navigation?.disconnect();
      resetLoad();
      latest.current.onReadiness?.({ status: "loading" });
      element.removeAttribute("src");
      pendingPick.current = null;
      frame.clearSpacing();
      frame.wantStyles(null);
      inspection.current = null;
      bridge.current?.dispose();
      bridge.current = null;
      latest.current.onPanCancel(record.renderId);
    };
  }, [record.renderId, record.channelId, record.previewUrl]);
  useEffect(() => {
    pendingPick.current = null;
    send({ type: "mode", payload: { mode } });
  }, [mode]);
  const transitionsSignature = JSON.stringify([props.transitions ?? [], props.transitionTargets ?? {}]);
  useEffect(() => {
    if (ready) sendTransitions();
  }, [ready, transitionsSignature]);
  useEffect(() => {
    if (treeWanted) refreshTree();
  }, [treeWanted]);
  useEffect(() => {
    const canvasCleared = clearSerial !== lastClearSerial.current;
    lastClearSerial.current = clearSerial;
    if (canvasCleared) pendingPick.current = null;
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
  return { ready, send, initialize, reportLoad, reportError, pendingPick, tree, scroll };
}
