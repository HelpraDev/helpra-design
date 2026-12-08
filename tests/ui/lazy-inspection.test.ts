import { describe, expect, test } from "vitest";
import type { DomNode, PreviewCommand } from "../../src/contracts/render.js";
import { LazyTreeSession } from "../../src/ui/lazyTreeSession.js";
import { PreviewInspection } from "../../src/ui/previewInspection.js";
import { previewTreeWanted } from "../../src/ui/previewTreeDemand.js";
import type { LiveSink, LiveSpacing, LiveStyles } from "../../src/ui/useLiveInspection.js";
import { computedStyles } from "./computedStylesFixture.js";

const ids = () => {
  let next = 0;
  return () => `request-${++next}`;
};
const node = (id: string): DomNode => ({ id, tag: "div", text: "", rect: { x: 0, y: 0, width: 1, height: 1 }, tokens: [], mapping: "unknown" });
const reply = (requestId: string, generation: number, truncated = false) => ({ nodes: [node("dom-1")], reply: { requestId, generation, truncated } });

describe("lazy tree negotiation", () => {
  test("a legacy peer stays in push mode and queries only on demand", () => {
    const session = new LazyTreeSession(ids());
    expect(session.settled).toBe(false);
    expect(session.complete).toBe(false);
    expect(session.acceptTree({ nodes: [node("dom:1")] })).toBe(true);
    expect(session.settled).toBe(true);
    // Legacy push trees carry no truncation signal, so they never prove completeness.
    expect(session.complete).toBe(false);
    expect(session.request(true)).toBeNull();
    expect(session.legacyRefresh(false)).toBeNull();
    expect(session.legacyRefresh(true)).toEqual({ type: "query-tree", payload: {} });
    expect(session.status).toEqual({ delivery: "legacy", generation: null, truncated: false });
  });

  test("accepts legacy pushes until the matching acknowledgment, then only correlated replies", () => {
    const session = new LazyTreeSession(ids());
    expect(session.announce(3)).toEqual({ type: "enable-lazy-tree", payload: { requestId: "request-1" } });
    // Negotiating peers never receive a legacy empty query while waiting for acknowledgment.
    expect(session.legacyRefresh(true)).toBeNull();
    expect(session.acceptTree({ nodes: [] })).toBe(true);
    expect(session.acknowledge({ requestId: "other", generation: 3 })).toBe(false);
    expect(session.acknowledge({ requestId: "request-1", generation: 4 })).toBe(true);
    expect(session.acceptTree({ nodes: [] })).toBe(false);
    expect(session.legacyRefresh()).toBeNull();
    // No consumer, no tree walk.
    expect(session.request(false)).toBeNull();
    const query = session.request(true);
    expect(query).toEqual({ type: "query-tree", payload: { requestId: "request-2" } });
    // One outstanding query at a time.
    expect(session.request(true)).toBeNull();
    expect(session.acceptTree(reply("request-2", 4))).toBe(true);
    expect(session.request(true)).toBeNull();
  });

  test("an invalidation in flight discards the stale reply and coalesces one fresh request", () => {
    const session = new LazyTreeSession(ids());
    session.announce(0);
    session.acknowledge({ requestId: "request-1", generation: 0 });
    session.request(true);
    session.dirty({ generation: 1, reason: "mutation" });
    expect(session.request(true)).toBeNull();
    expect(session.acceptTree(reply("request-2", 0))).toBe(false);
    expect(session.request(true)).toEqual({ type: "query-tree", payload: { requestId: "request-3" } });
    expect(session.acceptTree(reply("unrelated", 1))).toBe(false);
    expect(session.acceptTree(reply("request-3", 1))).toBe(true);
  });

  test("a closed inspector skips late rows and reopening can request the same generation again", () => {
    const session = new LazyTreeSession(ids());
    expect(session.shouldReadTree(false)).toBe(true);
    session.announce(0);
    session.acknowledge({ requestId: "request-1", generation: 0 });
    expect(session.request(true)).not.toBeNull();
    expect(session.shouldReadTree(false)).toBe(false);
    expect(session.request(true)).toEqual({ type: "query-tree", payload: { requestId: "request-3" } });
    expect(session.shouldReadTree(true)).toBe(true);
    expect(session.acceptTree(reply("request-3", 0))).toBe(true);
  });

  test("a truncated tree is not retried until the document changes", () => {
    const session = new LazyTreeSession(ids());
    expect(session.complete).toBe(false);
    session.announce(0);
    session.acknowledge({ requestId: "request-1", generation: 0 });
    session.request(true);
    expect(session.acceptTree(reply("request-2", 0, true))).toBe(true);
    expect(session.status.truncated).toBe(true);
    expect(session.complete).toBe(false);
    expect(session.request(true)).toBeNull();
    session.dirty({ generation: 1, reason: "resize" });
    expect(session.status.truncated).toBe(false);
    expect(session.complete).toBe(false);
    expect(session.request(true)).not.toBeNull();
    expect(session.acceptTree(reply("request-3", 1, false))).toBe(true);
    expect(session.complete).toBe(true);
  });

  test("a new announcement resets negotiation, as on navigation or remount", () => {
    const session = new LazyTreeSession(ids());
    session.announce(5);
    session.acknowledge({ requestId: "request-1", generation: 5 });
    session.announce(0);
    expect(session.delivery).toBe("negotiating");
    expect(session.acknowledge({ requestId: "request-1", generation: 0 })).toBe(false);
    expect(session.acceptTree({ nodes: [] })).toBe(true);
  });

  test("each document's ready keeps its own announcement and drops a previous document's mode", () => {
    const session = new LazyTreeSession(ids());
    // Announcement first, then v1 ready, in one document.
    session.announce(0);
    session.acknowledge({ requestId: "request-1", generation: 0 });
    expect(session.documentReady()).toBe(false);
    expect(session.delivery).toBe("lazy");
    // The next document never announces: legacy push mode returns without a timeout.
    expect(session.documentReady()).toBe(true);
    expect(session.status).toEqual({ delivery: "legacy", generation: null, truncated: false });
    expect(session.legacyRefresh()).toEqual({ type: "query-tree", payload: {} });
    // Ready before the announcement still negotiates that document.
    const fresh = new LazyTreeSession(ids());
    expect(fresh.documentReady()).toBe(false);
    expect(fresh.announce(1)).toEqual({ type: "enable-lazy-tree", payload: { requestId: "request-1" } });
    // Legacy-to-legacy reload also drops the prior document's state and selection.
    const legacy = new LazyTreeSession(ids());
    expect(legacy.documentReady()).toBe(false);
    expect(legacy.documentReady()).toBe(true);
  });

  test("an idle selected frame performs no tree walk until a consumer appears", () => {
    const session = new LazyTreeSession(ids());
    session.announce(0);
    session.acknowledge({ requestId: "request-1", generation: 0 });
    const closed = previewTreeWanted({ selected: true, inspectorOpen: false });
    expect(closed).toBe(false);
    expect(session.request(closed)).toBeNull();
    session.dirty({ generation: 1, reason: "mutation" });
    expect(session.request(closed)).toBeNull();
    const open = previewTreeWanted({ selected: true, inspectorOpen: true });
    expect(session.request(open)).toEqual({ type: "query-tree", payload: { requestId: "request-2" } });
    expect(previewTreeWanted({ selected: false, inspectorOpen: true })).toBe(false);
    expect(previewTreeWanted({ selected: true, inspectorOpen: true, commentDraftOpen: true })).toBe(false);
  });
});

function harness() {
  const session = new LazyTreeSession(ids());
  const sent: Pick<PreviewCommand, "type" | "payload">[] = [];
  const styles: (LiveStyles | null)[] = [];
  const spacing: (LiveSpacing | null)[] = [];
  const sink: LiveSink = { tree: () => {}, styles: (_, value) => styles.push(value), spacing: (_, value) => spacing.push(value) };
  const inspection = new PreviewInspection({ renderId: "render-1", artboardId: "artboard-1" }, session, (command) => sent.push(command), () => sink, ids());
  return { session, sent, styles, spacing, inspection };
}

describe("on-demand style and spacing queries", () => {
  test("legacy mounts never query styles; negotiated mounts query one selected handle", () => {
    const { session, sent, styles, inspection } = harness();
    inspection.wantStyles("dom-7");
    expect(sent).toHaveLength(0);
    session.announce(2);
    session.acknowledge({ requestId: "request-1", generation: 2 });
    inspection.wantStyles(null);
    inspection.wantStyles("dom-7");
    expect(sent).toEqual([{ type: "query-node-styles", payload: { requestId: "request-1", generation: 2, domId: "dom-7", computedOnly: true } }]);
    inspection.onStyles({ requestId: "other", generation: 2, status: "missing" });
    inspection.onStyles({ requestId: "request-1", generation: 2, status: "exact", domId: "dom-7", styles: computedStyles({ display: { computedValue: "flex", bindings: [], isHardcoded: true } }) });
    expect(styles.at(-1)).toMatchObject({ domId: "dom-7", status: "exact", styles: { display: { computedValue: "flex" } } });
    // Scrolling does not change computed styles.
    inspection.onDirty({ generation: 3, reason: "scroll" });
    expect(sent).toHaveLength(1);
    // A navigated document drops the handle and ignores replies for its pending request.
    inspection.wantStyles("dom-8");
    inspection.reset();
    expect(styles.at(-1)).toBeNull();
    inspection.onStyles({ requestId: "request-2", generation: 2, status: "exact", domId: "dom-8", styles: computedStyles({}) });
    expect(styles.at(-1)).toBeNull();
  });

  test("a stale style reply retries once at the newer generation", () => {
    const { session, sent, styles, inspection } = harness();
    session.announce(0);
    session.acknowledge({ requestId: "request-1", generation: 0 });
    inspection.wantStyles("dom-1");
    session.dirty({ generation: 1, reason: "mutation" });
    inspection.onDirty({ generation: 1, reason: "mutation" });
    inspection.onStyles({ requestId: "request-1", generation: 0, status: "stale" });
    expect(sent.at(-1)).toEqual({ type: "query-node-styles", payload: { requestId: "request-2", generation: 1, domId: "dom-1", computedOnly: true } });
    inspection.onStyles({ requestId: "request-2", generation: 1, status: "stale" });
    expect(styles.at(-1)).toMatchObject({ status: "stale" });
  });

  test("Alt-hover pulls spacing for the selected pair and clears on release", () => {
    const { session, sent, spacing, inspection } = harness();
    session.announce(4);
    session.acknowledge({ requestId: "request-1", generation: 4 });
    inspection.onSpacingHover({ generation: 4, hoveredId: "dom-2" }, null, { x: 0, y: 0 });
    expect(sent).toHaveLength(0);
    inspection.onSpacingHover({ generation: 4, hoveredId: "dom-2" }, "dom-1", { x: 0, y: 30 });
    expect(sent).toEqual([{ type: "query-spacing", payload: { requestId: "request-1", generation: 4, selectedId: "dom-1", hoveredId: "dom-2" } }]);
    const measurement = { relation: "sibling" as const, selectedRect: { x: 0, y: 0, width: 10, height: 10 }, hoveredRect: { x: 20, y: 0, width: 10, height: 10 }, gapX: 10, gapY: 0 };
    inspection.onSpacing({ requestId: "request-1", generation: 4, selectedId: "dom-1", hoveredId: "dom-2", status: "exact", measurement });
    expect(spacing.at(-1)).toEqual({ renderId: "render-1", artboardId: "artboard-1", measurement, scroll: { x: 0, y: 30 } });
    inspection.onScroll({ x: 0, y: 50 });
    expect(spacing.at(-1)?.scroll).toEqual({ x: 0, y: 50 });
    inspection.clearSpacing();
    expect(spacing.at(-1)).toBeNull();
    inspection.onSpacingHover({ generation: 4, hoveredId: "dom-3" }, "dom-1", { x: 0, y: 0 });
    inspection.onSpacing({ requestId: "request-2", generation: 4, status: "unrelated" });
    expect(spacing.at(-1)).toBeNull();
  });
});
