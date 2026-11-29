import type { DomNode, PreviewContextMenu, PreviewMode, PreviewNavigateArtboard, PreviewPan, PreviewTransitionRule, PreviewWheel, PreviewZoomWheel, RenderRecord } from "../contracts/render.js";
import type { Rect } from "../contracts/common.js";
import type { LiveSink } from "./useLiveInspection.js";

export interface PreviewContext {
  record: RenderRecord;
  nodes: DomNode[];
  scroll: { x: number; y: number };
  /** Location of a comment gesture in preview document coordinates. */
  commentPoint?: { x: number; y: number };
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
  hideLoading?: boolean;
  record: RenderRecord;
  viewport?: RenderRecord["viewport"];
  title: string;
  active: boolean;
  mode: PreviewMode;
  regionMode: boolean;
  selected: DomNode | null;
  onSelect: (node: DomNode | null, context: PreviewContext) => boolean | undefined;
  onTree: (nodes: DomNode[]) => void;
  onRegion: (rect: Rect, context: PreviewContext) => void;
  selectRequest?: SelectRequest;
  onDiagnostic: (message: string) => void;
  onScroll: (scroll: { x: number; y: number }) => void;
  onPan: (renderId: string, event: PreviewPan) => void;
  onContextMenu?: (
    artboardId: string,
    point: { x: number; y: number },
    event: PreviewContextMenu,
    onEditAction?: (action: "cut" | "copy" | "paste" | "selectAll", text?: string, menuId?: string) => void,
  ) => void;
  onZoomWheel: (event: PreviewZoomWheel, point: { x: number; y: number }) => void;
  onWheel: (event: PreviewWheel, point: { x: number; y: number }) => void;
  onPanCancel: (renderId: string) => void;
  onReadiness?: (readiness: PreviewReadiness) => void;
  onGestureEscape?: () => void;
  onEscape?: () => void;
  onFrameState?: (context: PreviewContext) => void;
  live?: PreviewLive;
  /** A consumer needs this document's DOM tree; idle negotiated frames perform no tree walk. */
  treeWanted?: boolean;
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
}
