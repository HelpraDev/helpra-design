import type { DomNode, PreviewContextMenu, PreviewMarquee, PreviewMode, PreviewNavigateArtboard, PreviewPan, PreviewTransitionRule, PreviewWheel, RenderRecord } from "../contracts/render.js";
import type { Rect } from "../contracts/common.js";
import type { LiveSink } from "./useLiveInspection.js";
import type { MarkerNode } from "./previewMarkerRects.js";
import type { CaptureLivePreview } from "../render/bridge-client.js";

export interface PreviewContext {
  markerRects?: ReadonlyMap<string, Rect | undefined>;
  record: RenderRecord;
  nodes: DomNode[];
  scroll: { x: number; y: number };
  capture?: CaptureLivePreview;
  queryRect?: (nodeId: string, instanceId: string | undefined, receive: (rect: Rect | undefined) => void) => () => void;
  /** Location of a comment gesture in preview document coordinates. */
  commentPoint?: { x: number; y: number };
  commentPick?: { id: string; state: "pending" | "fallback" | "resolved" };
  revealCommentPoint?: (point: { x: number; y: number }) => void;
  selector?: string;
  declarativeTarget?: string;
  matchedTransitionId?: string;
}
/** Authored nodes use nodeId; negotiated mounts also select anonymous rows by DOM handle. */
export interface SelectRequest {
  nodeId?: string;
  instanceId?: string;
  domId?: string;
  serial: number;
}
export interface PreviewLive {
  sink: LiveSink;
  /** The inspector is open for the selected handle. */
  stylesWanted: boolean;
  hoverDomId: string | null;
}
export type PreviewReadiness =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "error"; message?: string };

export interface PreviewProps {
  layer?: "pending" | "current" | "staging" | "outgoing";
  holdReveal?: boolean;
  onDocumentReady?: (context: PreviewContext) => void;
  onRevealFinished?: () => void;
  hideLoading?: boolean;
  record: RenderRecord;
  viewport?: RenderRecord["viewport"];
  title: string;
  active: boolean;
  mode: PreviewMode;
  /** Hand temporarily owns gestures while an existing comment pick can still settle. */
  keepPendingCommentPick?: boolean;
  regionMode: boolean;
  selected: DomNode | null;
  onSelect: (node: DomNode | null, context: PreviewContext) => boolean | undefined;
  onPreviewClick?: () => void;
  onCanvasSelection?: (action: 'toggle' | 'all') => void;
  onMarquee?: (renderId: string, event: PreviewMarquee, clientPoint: { x: number; y: number }) => void;
  onTree: (nodes: DomNode[]) => void;
  onRegion: (rect: Rect, context: PreviewContext) => void;
  selectRequest?: SelectRequest;
  onDiagnostic: (message: string) => void;
  onScroll: (scroll: { x: number; y: number }) => void;
  onPan: (renderId: string, event: PreviewPan, origin?: { x: number; y: number }) => void;
  onContextMenu?: (
    artboardId: string,
    point: { x: number; y: number },
    event: PreviewContextMenu,
    onEditAction?: (action: "cut" | "copy" | "paste" | "selectAll", text?: string, menuId?: string) => void,
  ) => void;
  onWheel: (event: PreviewWheel, point: { x: number; y: number }, channelId: string) => void;
  onPanCancel: (renderId: string) => void;
  onReadiness?: (readiness: PreviewReadiness) => void;
  onGrantExpired?: (record: RenderRecord) => void;
  onRecoveredRender?: (previous: RenderRecord, recovered: RenderRecord) => void;
  onNavigationFailure?: () => boolean;
  onNavigationReady?: (url: string | undefined) => void;
  onEscape?: () => void;
  onFrameState?: (context: PreviewContext) => void;
  live?: PreviewLive;
  /** A consumer needs this document's DOM tree; idle negotiated frames perform no tree walk. */
  treeWanted?: boolean;
  markerNodes?: ReadonlyMap<string, MarkerNode>;
  /** Monotonic counter incremented on explicit canvas deselection. */
  clearSerial?: number;
  /** Explicit screen transition rules configured on this artboard. */
  transitions?: readonly PreviewTransitionRule[];
  /** Map of all project artboard IDs to names (used for declarative HTML link labels). */
  transitionTargets?: Record<string, string>;
  /** Fired when clicking an element with an explicit or declarative screen transition. */
  onNavigate?: (sourceArtboardId: string, event: PreviewNavigateArtboard) => void;
  /** Fired when Alt+ArrowLeft is pressed while keyboard focus is inside the preview iframe. */
  onNavigateBack?: () => void;
  /** Fired when Alt+ArrowRight is pressed inside the fullscreen preview iframe. */
  onNavigateForward?: () => void;
}
