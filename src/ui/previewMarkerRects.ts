import { browserUuid } from '../shared/browser-uuid.js';
import type { Rect } from "../contracts/common.js";
import type { Anchor } from "../contracts/review.js";
import { showCommentOverlay } from "./commentState.js";
import type { Comments } from "./models.js";

export type MarkerNode = { nodeId: string; instanceId?: string };

export function markerNodeKey(node: Pick<Anchor, "nodeId" | "instanceId">): string {
  return JSON.stringify([node.nodeId, node.instanceId]);
}

export function commentMarkerNodes(comments: Comments | null, showOpen: boolean, threadId: string, hovered: string | null) {
  const frames = new Map<string, Map<string, MarkerNode>>();
  for (const { thread, anchorStatus } of comments?.threads ?? []) {
    if (!showCommentOverlay(thread, showOpen, threadId, hovered)) continue;
    const target = anchorStatus.status === "exact" ? anchorStatus.anchor : thread.target;
    if (target.kind !== "node" || !target.nodeId) continue;
    const nodes = frames.get(target.artboardId) ?? new Map<string, MarkerNode>();
    nodes.set(markerNodeKey(target), { nodeId: target.nodeId, instanceId: target.instanceId });
    frames.set(target.artboardId, nodes);
  }
  return frames;
}

/** Only authored anchors need live geometry. Region pins already have document coordinates. */
export class PreviewMarkerRects {
  private batchFrame?: number;
  private refreshAgain = false;
  private targets?: ReadonlyMap<string, MarkerNode>;
  private readonly requests = new Map<string, string>();
  readonly rects = new Map<string, Rect | undefined>();

  configure(targets: ReadonlyMap<string, MarkerNode> | undefined) {
    this.cancelBatch();
    this.targets = targets;
    for (const key of this.rects.keys()) if (!targets?.has(key)) this.rects.delete(key);
  }

  private cancelBatch() {
    if (this.batchFrame !== undefined) cancelAnimationFrame(this.batchFrame);
    this.batchFrame = undefined;
    this.refreshAgain = false;
    this.requests.clear();
  }

  resetDocument() {
    this.cancelBatch();
    this.rects.clear();
  }

  refresh(query: (requestId: string, node: MarkerNode) => void) {
    if (this.batchFrame !== undefined) {
      this.refreshAgain = true;
      return;
    }
    this.requests.clear();
    const entries = this.targets?.entries();
    if (!entries) return;
    // Yield between groups of pins so a heavily commented frame still handles input.
    const nextBatch = () => {
      this.batchFrame = undefined;
      for (let index = 0; index < 8; index++) {
        const next = entries.next();
        if (next.done) {
          if (this.refreshAgain) {
            this.refreshAgain = false;
            this.refresh(query);
          }
          return;
        }
        const [key, node] = next.value;
        const id = browserUuid();
        this.requests.set(id, key);
        query(id, node);
      }
      this.batchFrame = requestAnimationFrame(nextBatch);
    };
    nextBatch();
  }

  accept(id: string, rect: Rect | undefined): boolean {
    const key = this.requests.get(id);
    if (key === undefined) return false;
    this.requests.delete(id);
    const prior = this.rects.get(key);
    if (this.rects.has(key) && prior?.x === rect?.x && prior?.y === rect?.y &&
        prior?.width === rect?.width && prior?.height === rect?.height) return false;
    this.rects.set(key, rect);
    return true;
  }
}
