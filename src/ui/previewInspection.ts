import { browserUuid } from '../shared/browser-uuid.js';
import type { NodeStylesResult, PreviewCommand, SpacingHover, SpacingResult, TreeDirty } from "../contracts/render.js";
import type { LazyTreeSession } from "./lazyTreeSession.js";
import type { LiveSink, LiveSpacing } from "./useLiveInspection.js";

type Command = Pick<PreviewCommand, "type" | "payload">;
type Scroll = { x: number; y: number };

/**
 * On-demand style and spacing queries for one negotiated mount. Styles are read for one
 * selected handle; spacing is pulled only for an Alt-hover pair reported by the SDK.
 */
export class PreviewInspection {
  private stylesFor: string | null = null;
  private stylesRequest: { requestId: string; domId: string } | null = null;
  private stylesInvalidated = false;
  private staleRetry = false;
  private spacingRequest: string | null = null;
  private spacing: LiveSpacing | null = null;
  private pendingScroll: Scroll = { x: 0, y: 0 };

  constructor(
    private readonly record: { renderId: string; artboardId: string },
    private readonly session: LazyTreeSession,
    private readonly send: (command: Command) => void,
    private readonly sink: () => LiveSink | undefined,
    private readonly newId: () => string = () => browserUuid(),
  ) {}

  /** A new document invalidates handles and every pending request. */
  reset(): void {
    this.stylesFor = null;
    this.stylesRequest = null;
    this.stylesInvalidated = false;
    this.staleRetry = false;
    this.sink()?.styles(this.record.renderId, null);
    this.clearSpacing();
  }

  /** Null releases the consumer; a legacy peer never receives negotiated commands. */
  wantStyles(domId: string | null): void {
    const next = this.session.lazy ? domId : null;
    if (next === this.stylesFor) return;
    this.stylesFor = next;
    this.stylesRequest = null;
    this.staleRetry = false;
    if (next) this.queryStyles();
    else this.sink()?.styles(this.record.renderId, null);
  }

  private queryStyles(): void {
    const domId = this.stylesFor;
    const generation = this.session.generation;
    if (!domId || generation === null) return;
    const requestId = this.newId();
    this.stylesRequest = { requestId, domId };
    this.stylesInvalidated = false;
    this.sink()?.styles(this.record.renderId, { renderId: this.record.renderId, domId, status: "loading" });
    this.send({ type: "query-node-styles", payload: { requestId, generation, domId, computedOnly: true } });
  }

  onStyles(payload: NodeStylesResult): void {
    const request = this.stylesRequest;
    if (!request || payload.requestId !== request.requestId || request.domId !== this.stylesFor) return;
    this.stylesRequest = null;
    // A stale reply is retried once at the newer generation.
    if ((payload.status === "stale" && !this.staleRetry) || this.stylesInvalidated) {
      this.staleRetry = payload.status === "stale";
      this.queryStyles();
      return;
    }
    this.staleRetry = false;
    this.sink()?.styles(this.record.renderId, {
      renderId: this.record.renderId,
      domId: request.domId,
      status: payload.status,
      ...(payload.status === "exact" ? { styles: payload.styles } : {}),
    });
  }

  /** Layout and authored mutations can change computed styles; scrolling cannot. */
  onDirty(payload: TreeDirty): void {
    if (payload.reason === "scroll" || !this.stylesFor) return;
    if (this.stylesRequest) this.stylesInvalidated = true;
    else this.queryStyles();
  }

  onSpacingHover(payload: SpacingHover, selectedId: string | null, scroll: Scroll): void {
    const generation = this.session.generation;
    if (!payload.hoveredId || !selectedId || payload.hoveredId === selectedId || !this.session.lazy || generation === null) {
      this.clearSpacing();
      return;
    }
    const requestId = this.newId();
    this.spacingRequest = requestId;
    this.pendingScroll = scroll;
    this.send({ type: "query-spacing", payload: { requestId, generation, selectedId, hoveredId: payload.hoveredId } });
  }

  onSpacing(payload: SpacingResult): void {
    if (payload.requestId !== this.spacingRequest) return;
    this.spacingRequest = null;
    if (payload.status !== "exact") {
      this.setSpacing(null);
      return;
    }
    this.setSpacing({ ...this.record, measurement: payload.measurement, scroll: this.pendingScroll });
  }

  onScroll(scroll: Scroll): void {
    this.pendingScroll = scroll;
    if (this.spacing) this.setSpacing({ ...this.spacing, scroll });
  }

  /** Alt release, exit, selection change and unmount clear the overlay. */
  clearSpacing(): void {
    this.spacingRequest = null;
    if (this.spacing) this.setSpacing(null);
  }

  private setSpacing(value: LiveSpacing | null): void {
    this.spacing = value;
    this.sink()?.spacing(this.record.renderId, value);
  }
}
