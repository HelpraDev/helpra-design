import { describe, expect, test } from "vitest";
import { findElementsInputSchema, findElementsOutputSchema, type FindElementsOutput } from "../../src/contracts/find-elements.js";
import type { DomNode } from "../../src/contracts/render.js";
import { identitySchema } from "../../src/ui/session.schemas.js";
import {
  FIND_ELEMENTS, designIdFromHint, groupRepeats, locateInput, matchRepeatNode, mergeRepeats, nextPageInput,
  repeatDiagnostics, repeatSelector, repeatText, repeatsUnavailable, startRepeats,
} from "../../src/ui/structuralRepeats.js";

const hash = (char: string) => `sha256:${char.repeat(64)}`;
const revision = hash("e");
const scope = { workingCopyId: "wc-1", contentRevision: revision, artboardId: "artboard-a" };
const match = (artboardId: string, structuralHash: string, clusterCount = 1, selectorHint = "div.card", textSnippet = "Card") => ({
  artboardId, pageId: "page-1", canvasId: "canvas-1", sourcePath: "pages/a.html", fileHash: hash("f"),
  textSnippet, structuralHash, clusterId: structuralHash, clusterCount, selectorHint,
});
const output = (matches: ReturnType<typeof match>[], total = matches.length, extra: Partial<FindElementsOutput> = {}): FindElementsOutput =>
  findElementsOutputSchema.parse({
    workingCopyId: "wc-1", contentRevision: revision, matches, total,
    coverage: { complete: true, known: 3, unknown: 0, warnings: [] }, warnings: [], ...extra,
  });

describe("structural repeat search input", () => {
  test("uses the authored design ID when the selector grammar accepts it", () => {
    expect(repeatSelector({ tag: "BUTTON", nodeId: "cta-primary" })).toBe('button[data-design-id="cta-primary"]');
    // Quotes cannot be escaped in the frozen grammar; fall back to the tag.
    expect(repeatSelector({ tag: "div", nodeId: 'a"b' })).toBe("div");
    expect(repeatSelector({ tag: "svg:path" })).toBeUndefined();
  });

  test("anonymous elements are narrowed by folded text within the selected artboard", () => {
    expect(repeatText({ text: "  Hello\n   world ", ownText: "" })).toBe("Hello world");
    expect(repeatText({ text: "x".repeat(199) + "😀", ownText: undefined })).toBe("x".repeat(199));
    const input = locateInput({ tag: "div", text: "Card  title" }, scope);
    expect(input).toEqual({ workingCopyId: "wc-1", contentRevision: revision, selector: "div", text: "Card title", scope: { artboardId: "artboard-a" }, limit: 5 });
    expect(findElementsInputSchema.safeParse(input).success).toBe(true);
    expect(locateInput({ tag: "div", text: "  " }, scope)).toBeNull();
    expect(locateInput({ tag: "a", nodeId: "nav", text: "Home" }, scope)).toMatchObject({ selector: 'a[data-design-id="nav"]' });
    expect(locateInput({ tag: "a", nodeId: "nav", text: "Home" }, scope)).not.toHaveProperty("text");
  });

  test("pages through the project-wide cluster and keeps per-occurrence targets", () => {
    const located = output([match("artboard-a", hash("1"), 3), match("artboard-a", hash("2"))]);
    const first = output([
      match("artboard-a", hash("1"), 3, 'section.card[data-design-id="card-a"]', "Alpha"),
      match("artboard-b", hash("1"), 3, "section.card", "Beta"),
    ], 3, { nextCursor: "cursor-1" });
    const result = startRepeats(located, first)!;
    expect(result).toMatchObject({ structuralHash: hash("1"), total: 3, ambiguous: true, nextCursor: "cursor-1" });
    expect(result.occurrences[0]).toEqual({ artboardId: "artboard-a", sourcePath: "pages/a.html", selectorHint: 'section.card[data-design-id="card-a"]', textSnippet: "Alpha", designId: "card-a" });
    expect(result.occurrences[1]).not.toHaveProperty("designId");
    // The continuation keeps the revision and structural filter and carries only the cursor.
    expect(nextPageInput(result)).toEqual({ workingCopyId: "wc-1", contentRevision: revision, structuralHash: hash("1"), cursor: "cursor-1", limit: 100 });
    const merged = mergeRepeats(result, output([match("artboard-b", hash("1"), 3, "section.card", "Gamma")], 3));
    expect(merged.occurrences.map((item) => item.textSnippet)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(merged).not.toHaveProperty("nextCursor");
    expect(nextPageInput(merged)).toBeNull();
    expect(groupRepeats(merged, "artboard-a").map((group) => [group.artboardId, group.current, group.occurrences.length]))
      .toEqual([["artboard-a", true, 1], ["artboard-b", false, 2]]);
    expect(() => mergeRepeats(result, output([], 0, { contentRevision: hash("d") }))).toThrow();
    expect(startRepeats(output([]), output([]))).toBeNull();
  });

  test("preserves coverage and warnings on empty locate results and matches anonymous DOM nodes", () => {
    const warning = (message: string) => ({ code: "react_skipped", severity: "warning" as const, message });
    const empty = output([], 0, {
      coverage: { complete: false, known: 0, unknown: 1, warnings: [warning("React entrypoint skipped")] },
      warnings: [warning("No static HTML")],
    });
    expect(repeatDiagnostics(empty)).toEqual({
      coverage: { complete: false, known: 0, unknown: 1 },
      warnings: ["React entrypoint skipped", "No static HTML"],
    });
    const dom = (id: string, tag: string, text: string, nodeId?: string): DomNode => ({
      id, tag, text, ...(nodeId ? { nodeId } : {}), rect: { x: 0, y: 0, width: 10, height: 10 }, tokens: [], mapping: "unknown",
    });
    const nodes = [
      dom("d0", "section", "Card"),
      dom("d1", "div", "Card  one"),
      dom("d2", "div", "Card one"),
      dom("d3", "button", "Save", "save-btn"),
      dom("d4", "button", "Delete"),
    ];
    // Unique tag+text match wins; ambiguous equal-snippet siblings (including cross-cluster bare tags) never guess.
    expect(matchRepeatNode(nodes, { selectorHint: "section.card", textSnippet: "Card" })?.id).toBe("d0");
    expect(matchRepeatNode(nodes, { selectorHint: "div", textSnippet: "Card one" })).toBeNull();
    expect(matchRepeatNode(nodes, { selectorHint: "div.card", textSnippet: "Card one" })).toBeNull();
    // Absent target never falls back to an unrelated button like "Delete".
    expect(matchRepeatNode(nodes, { selectorHint: "button.primary", textSnippet: "Confirm" })).toBeNull();
    // A snippet truncated at a surrogate pair after a space (238 units) still sees both exact and longer siblings.
    const prefix238 = "a".repeat(238);
    const emojiCutNodes = [dom("t0", "div", prefix238), dom("t1", "div", `${prefix238} 😀`)];
    expect(matchRepeatNode(emojiCutNodes, { selectorHint: "div.card", textSnippet: prefix238 })).toBeNull();
    expect(matchRepeatNode([emojiCutNodes[1]!], { selectorHint: "div.card", textSnippet: prefix238 })?.id).toBe("t1");
    // A truncated tree never proves an anonymous candidate is unique; a 500-unit raw whitespace or split-surrogate clip also refuses to guess.
    expect(matchRepeatNode([dom("u0", "section", "Card")], { selectorHint: "section.card", textSnippet: "Card" }, { treeTruncated: true })).toBeNull();
    const whitespaceClipped = [dom("w0", "div", `Hello${" ".repeat(495)}`), dom("w1", "div", "Hello world")];
    expect(matchRepeatNode(whitespaceClipped, { selectorHint: "div.card", textSnippet: "Hello world" })).toBeNull();
    const splitSurrogateClip = [dom("s0", "div", `${prefix238}${" ".repeat(261)}\uD83D`), dom("s1", "div", prefix238)];
    expect(matchRepeatNode(splitSurrogateClip, { selectorHint: "div.card", textSnippet: prefix238 })).toBeNull();
    expect(matchRepeatNode([dom("w2", "div", "x".repeat(500))], { selectorHint: "div.card", textSnippet: "x".repeat(240) })?.id).toBe("w2");
    expect(matchRepeatNode(nodes, { selectorHint: 'button[data-design-id="save-btn"]', textSnippet: "Save", designId: "save-btn" })?.id).toBe("d3");
    expect(matchRepeatNode(nodes, { selectorHint: 'button[data-design-id="missing"]', textSnippet: "Save", designId: "missing" })).toBeNull();
  });

  test("service identity schema accepts advertised design_find_elements", () => {
    expect(identitySchema.safeParse({
      actor: "human",
      mode: "local",
      previewOrigin: "http://127.0.0.1:4311",
      operations: ["design_list_projects", FIND_ELEMENTS],
    }).success).toBe(true);
  });

  test("reports incomplete coverage and bounded warnings across pages", () => {
    const warning = (message: string) => ({ code: "partial_html", severity: "warning" as const, message });
    const located = output([match("artboard-a", hash("1"))]);
    const first = output([match("artboard-a", hash("1"))], 2, {
      nextCursor: "cursor-1",
      coverage: { complete: false, known: 2, unknown: 3, warnings: [warning("React artboards are not indexed")] },
      warnings: [warning("Partial traversal")],
    });
    const result = startRepeats(located, first)!;
    expect(result.coverage).toEqual({ complete: false, known: 2, unknown: 3 });
    expect(result.warnings).toEqual(["React artboards are not indexed", "Partial traversal"]);
    const more = mergeRepeats(result, output([match("artboard-c", hash("1"))], 2, {
      warnings: ["Partial traversal", "a", "b", "c", "d"].map(warning),
    }));
    expect(more.coverage.complete).toBe(false);
    expect(more.warnings).toHaveLength(5);
  });

  test("reads authored design IDs from selector hints", () => {
    expect(designIdFromHint('div[data-design-id="hero-card"].card')).toBe("hero-card");
    expect(designIdFromHint("button[data-design-id='cta']")).toBe("cta");
    expect(designIdFromHint("a[data-design-id=nav_home]")).toBe("nav_home");
    expect(designIdFromHint("div.card[role=\"region\"]")).toBeUndefined();
  });

  test("only a missing or unsupported operation degrades; other failures are errors", () => {
    expect(repeatsUnavailable("unknown_operation")).toBe(true);
    expect(repeatsUnavailable("not_implemented")).toBe(true);
    expect(repeatsUnavailable("operation_forbidden")).toBe(true);
    for (const code of ["invalid_input", "not_found", "invalid_response", "resource_limit"]) expect(repeatsUnavailable(code)).toBe(false);
  });
});
