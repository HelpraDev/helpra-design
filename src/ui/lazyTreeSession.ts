import { browserUuid } from '../shared/browser-uuid.js';
import type { PreviewCommand, QueryTreeResponse, TreeDirty } from "../contracts/render.js";

export type TreeDelivery = "legacy" | "negotiating" | "lazy";
type Command = Pick<PreviewCommand, "type" | "payload">;

export interface TreeStatus {
  delivery: TreeDelivery;
  generation: number | null;
  truncated: boolean;
}

/**
 * Editor side of one mounted document's tree negotiation. Every mount starts in legacy push
 * mode and changes delivery only after the SDK acknowledges this session's opt-in.
 */
export class LazyTreeSession {
  delivery: TreeDelivery = "legacy";
  generation: number | null = null;
  truncated = false;
  private enableId: string | null = null;
  private pending: string | null = null;
  private stale = true;
  private treeLoaded = false;
  /** The current document announced before its v1 ready event. */
  private announced = false;
  /** At least one document has already sent v1 ready on this mount. */
  private readySeen = false;

  constructor(private readonly newId: () => string = () => browserUuid()) {}

  get status(): TreeStatus {
    return { delivery: this.delivery, generation: this.generation, truncated: this.truncated };
  }

  /** True once a non-stale tree response has arrived for the current document. */
  get settled(): boolean {
    return this.delivery !== "negotiating" && this.treeLoaded && !this.stale;
  }

  /** True only when a negotiated tree explicitly proved completeness (`truncated: false`). */
  get complete(): boolean {
    return this.delivery === "lazy" && this.treeLoaded && !this.stale && !this.truncated;
  }

  /** A document without an announcement returns this mount to legacy push mode. */
  reset(): void {
    this.delivery = "legacy";
    this.generation = null;
    this.truncated = false;
    this.enableId = null;
    this.pending = null;
    this.stale = true;
    this.treeLoaded = false;
  }

  /** A capability announcement means a fresh document: reset and opt in. */
  announce(generation: number): Command {
    this.announced = true;
    this.readySeen = false;
    this.delivery = "negotiating";
    this.generation = generation;
    this.truncated = false;
    this.pending = null;
    this.stale = true;
    this.treeLoaded = false;
    this.enableId = this.newId();
    return { type: "enable-lazy-tree", payload: { requestId: this.enableId } };
  }

  acknowledge(payload: { requestId: string; generation: number }): boolean {
    if (this.delivery === "legacy" || payload.requestId !== this.enableId) return false;
    // A repeated enable acknowledges the current generation without resetting the mount.
    if (this.delivery === "negotiating") {
      this.delivery = "lazy";
      this.stale = true;
      this.treeLoaded = false;
      this.pending = null;
      this.truncated = false;
    }
    this.generation = payload.generation;
    return true;
  }

  dirty(payload: TreeDirty): void {
    if (this.delivery !== "lazy") return;
    if (this.generation === null || payload.generation >= this.generation) this.generation = payload.generation;
    this.stale = true;
    this.truncated = false;
  }

  /** Retire a late inspector request before parsing its rows after the inspector closed. */
  shouldReadTree(demand: boolean): boolean {
    if (demand || !this.lazy) return true;
    this.pending = null;
    return false;
  }

  /** Returns whether the rows belong to this session's current tree. */
  acceptTree(payload: QueryTreeResponse): boolean {
    if (!payload.reply) {
      if (this.delivery === "lazy") return false;
      if (this.delivery === "legacy") {
        this.stale = false;
        this.treeLoaded = true;
      }
      return true;
    }
    const { requestId, generation, truncated } = payload.reply;
    if (this.delivery !== "lazy" || requestId !== this.pending) return false;
    this.pending = null;
    if (generation !== this.generation) return false;
    this.stale = false;
    this.treeLoaded = true;
    this.truncated = truncated;
    return true;
  }

  /**
   * Each document sends one v1 ready. A replacement document that did not announce (whether
   * transitioning from lazy to legacy or reloading legacy to legacy) resets to legacy push mode
   * and returns true so prior document state and selection are dropped.
   */
  documentReady(): boolean {
    const dropped = !this.announced && (this.delivery !== "legacy" || this.readySeen);
    if (dropped) this.reset();
    this.announced = false;
    this.readySeen = true;
    return dropped;
  }

  /** One outstanding correlated query, only while a consumer needs a changed tree. */
  request(demand: boolean): Command | null {
    if (this.delivery !== "lazy" || !demand || !this.stale || this.pending) return null;
    this.pending = this.newId();
    return { type: "query-tree", payload: { requestId: this.pending } };
  }

  /** Legacy peers receive an empty query only on demand; negotiating and lazy peers never do. */
  legacyRefresh(demand = true): Command | null {
    return this.delivery === "legacy" && demand ? { type: "query-tree", payload: {} } : null;
  }

  get lazy(): boolean {
    return this.delivery === "lazy" && this.generation !== null;
  }
}
