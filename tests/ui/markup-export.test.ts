import { describe, expect, test } from "vitest";
import type { ComputedNodeStyles, DomNode } from "../../src/contracts/render.js";
import { styleDeclarations, toHtml, toJsx, tokenValue } from "../../src/ui/markupExport.js";
import { computedStyles } from "./computedStylesFixture.js";

const row = (id: string, tag: string, text: string, parentId?: string, extra: Partial<DomNode> = {}): DomNode => ({
  id, tag, text, ...(parentId ? { parentId } : {}), rect: { x: 0, y: 0, width: 1, height: 1 }, tokens: [], mapping: "unknown", ...extra,
});
const styles: ComputedNodeStyles = computedStyles({
  display: { computedValue: "flex", bindings: [], isHardcoded: true },
  flexDirection: { computedValue: "row", bindings: [], isHardcoded: null },
  gap: { computedValue: "12px", bindings: [{ customProperty: "--space-3", match: "computed-value" }], isHardcoded: false },
  padding: { computedValue: "0px", bindings: [], isHardcoded: null },
  gridTemplateColumns: { computedValue: "1fr 1fr", bindings: [], isHardcoded: true },
  backgroundColor: {
    computedValue: "rgb(60, 60, 60)",
    bindings: [
      { customProperty: "--text-muted", match: "computed-value" },
      { customProperty: "--card-bg", match: "reference", tokenPath: "color.card" },
    ],
    isHardcoded: false,
  },
  color: { computedValue: "rgb(231, 228, 222)", bindings: [{ customProperty: "--text", match: "computed-value" }], isHardcoded: true },
  boxShadow: {
    computedValue: "rgba(0, 0, 0, 0.2) 0px 1px 2px",
    bindings: [{ customProperty: "--shadow-lift", match: "computed-value" }, { customProperty: "--shadow-card", match: "computed-value" }],
    isHardcoded: false,
  },
});

describe("markup copy with confirmed tokens", () => {
  test("only a winning reference or a single proven candidate replaces the literal", () => {
    expect(tokenValue(styles.backgroundColor!)).toBe("var(--card-bg)");
    expect(tokenValue(styles.gap!)).toBe("var(--space-3)");
    // An equal-valued literal stays a literal.
    expect(tokenValue(styles.color!)).toBe("rgb(231, 228, 222)");
    // Several equal-valued candidates are not a proof.
    expect(tokenValue(styles.boxShadow!)).toBe("rgba(0, 0, 0, 0.2) 0px 1px 2px");
  });

  test("copied values never change computed geometry or guess indeterminate provenance", () => {
    const ref = (customProperty: string) => ({ customProperty, match: "reference" as const });
    // Two side tokens collapse into one value only by changing the box.
    expect(tokenValue({ computedValue: "8px 16px", bindings: [ref("--space-2"), ref("--space-4")], isHardcoded: false }, "padding")).toBe("8px 16px");
    // One side token cannot stand for the whole shorthand.
    expect(tokenValue({ computedValue: "8px 0px 0px 0px", bindings: [ref("--space-2")], isHardcoded: false }, "padding")).toBe("8px 0px 0px 0px");
    expect(tokenValue({ computedValue: "8px 8px", bindings: [ref("--radius")], isHardcoded: false }, "borderRadius")).toBe("8px 8px");
    // Indeterminate provenance keeps the literal even with a reference binding.
    expect(tokenValue({ computedValue: "16px", bindings: [ref("--space-4")], isHardcoded: null }, "padding")).toBe("16px");
    expect(tokenValue({ computedValue: "16px", bindings: [ref("--space-4")], isHardcoded: true }, "padding")).toBe("16px");
    // Exact single-value tokens are substituted; a function value counts as one value.
    expect(tokenValue({ computedValue: "16px", bindings: [ref("--space-4")], isHardcoded: false }, "padding")).toBe("var(--space-4)");
    expect(tokenValue({ computedValue: "rgb(15, 23, 42)", bindings: [ref("--text")], isHardcoded: false }, "color")).toBe("var(--text)");
    expect(tokenValue({ computedValue: "repeat(2, minmax(0, 1fr))", bindings: [ref("--columns")], isHardcoded: false }, "gridTemplateColumns")).toBe("var(--columns)");
  });

  test("declarations skip defaults and layout properties the display does not use", () => {
    expect(styleDeclarations(styles)).toEqual([
      ["display", "flex"],
      ["gap", "var(--space-3)"],
      ["color", "rgb(231, 228, 222)"],
      ["backgroundColor", "var(--card-bg)"],
      ["boxShadow", "rgba(0, 0, 0, 0.2) 0px 1px 2px"],
    ]);
    expect(styleDeclarations(undefined)).toEqual([]);
  });

  test("HTML and JSX copy the selected subtree with escaped text and root styles", () => {
    const nodes = [
      row("dom-0", "main", "ignored"),
      row("dom-1", "section", "Title <b> & {x}", "dom-0", { nodeId: "card", ownText: "" }),
      row("dom-2", "h2", "Title <b>", "dom-1"),
      row("dom-3", "img", "", "dom-1"),
      row("dom-4", "p", "& {x}", "dom-1"),
    ];
    expect(toHtml(nodes, "dom-1", styles)).toBe([
      '<section data-design-id="card" style="display: flex; gap: var(--space-3); color: rgb(231, 228, 222); background-color: var(--card-bg); box-shadow: rgba(0, 0, 0, 0.2) 0px 1px 2px">',
      "  <h2>Title &lt;b&gt;</h2>",
      "  <img>",
      "  <p>&amp; {x}</p>",
      "</section>",
    ].join("\n"));
    expect(toJsx(nodes, "dom-1", styles)).toBe([
      '<section data-design-id="card" style={{ display: "flex", gap: "var(--space-3)", color: "rgb(231, 228, 222)", backgroundColor: "var(--card-bg)", boxShadow: "rgba(0, 0, 0, 0.2) 0px 1px 2px" }}>',
      '  <h2>{"Title <b>"}</h2>',
      "  <img />",
      '  <p>{"& {x}"}</p>',
      "</section>",
    ].join("\n"));
    expect(toHtml(nodes, "missing")).toBe("");
  });
});
