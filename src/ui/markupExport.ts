import { localized } from "./localizedCopy.js";
import type { ComputedNodeStyles, DomNode, StylePropertyInspection } from "../contracts/render.js";

type StyleKey = keyof ComputedNodeStyles & string;
const ORDER: StyleKey[] = [
  "display", "flexDirection", "justifyContent", "alignItems", "gap", "gridTemplateColumns", "gridTemplateRows",
  "padding", "margin", "fontFamily", "fontSize", "fontWeight", "lineHeight", "color", "backgroundColor",
  "borderRadius", "boxShadow",
];
const DEFAULTS: Partial<Record<StyleKey, readonly string[]>> = {
  flexDirection: ["row"], justifyContent: ["normal"], alignItems: ["normal"], gap: ["normal", "0px"],
  gridTemplateColumns: ["none"], gridTemplateRows: ["none"], padding: ["0px"], margin: ["0px"],
  lineHeight: ["normal"], backgroundColor: ["rgba(0, 0, 0, 0)", "transparent"], borderRadius: ["0px"], boxShadow: ["none"],
};
const FLEX_OR_GRID: StyleKey[] = ["justifyContent", "alignItems", "gap"];
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const MAX_NODES = 400;
const MAX_DEPTH = 32;

/** Box and track values whose computed form can list one value per side or track. */
const MULTI_VALUE: ReadonlySet<string> = new Set(["padding", "margin", "borderRadius", "gap", "gridTemplateColumns", "gridTemplateRows"]);

/** Counts whitespace-separated top-level values, ignoring spaces inside parentheses. */
export function topLevelValues(value: string): number {
  let depth = 0;
  let count = 0;
  let inValue = false;
  for (const char of value.trim()) {
    if (char === "(") depth++;
    else if (char === ")") depth = Math.max(0, depth - 1);
    if (/\s/.test(char) && depth === 0) inValue = false;
    else if (!inValue) {
      inValue = true;
      count++;
    }
  }
  return count;
}

/**
 * A token replaces the whole literal only when that is provably exact: the declaration is a
 * proven token value with one unambiguous binding, and a multi-part box or track value is never
 * collapsed into a single variable.
 */
export function tokenValue(property: StylePropertyInspection, key?: string): string {
  if (property.isHardcoded !== false) return property.computedValue;
  const references = property.bindings.filter((binding) => binding.match === "reference");
  const candidates = references.length ? references : property.bindings;
  const [binding] = candidates;
  if (candidates.length !== 1 || !binding) return property.computedValue;
  if (key && MULTI_VALUE.has(key) && topLevelValues(property.computedValue) > 1) return property.computedValue;
  return `var(${binding.customProperty})`;
}

export const cssName = (key: string) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** Non-default declarations in a stable order; layout details only where the display uses them. */
export function styleDeclarations(styles: ComputedNodeStyles | undefined): [StyleKey, string][] {
  if (!styles) return [];
  const display = styles.display?.computedValue ?? "";
  const flex = display.includes("flex");
  const grid = display.includes("grid");
  return ORDER.flatMap((key): [StyleKey, string][] => {
    const property = styles[key];
    if (!property?.computedValue) return [];
    if (FLEX_OR_GRID.includes(key) && !flex && !grid) return [];
    if (key === "flexDirection" && !flex) return [];
    if (key.startsWith("gridTemplate") && !grid) return [];
    const value = tokenValue(property, key);
    if (!value.startsWith("var(") && DEFAULTS[key]?.includes(value)) return [];
    return [[key, value]];
  });
}

interface Tree {
  root: DomNode;
  children: Map<string, DomNode[]>;
}
function subtree(nodes: readonly DomNode[], rootId: string): Tree | null {
  const root = nodes.find((node) => node.id === rootId);
  if (!root) return null;
  const children = new Map<string, DomNode[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const siblings = children.get(node.parentId);
    if (siblings) siblings.push(node);
    else children.set(node.parentId, [node]);
  }
  return { root, children };
}
const safeTag = (tag: string) => (/^[a-z][a-z0-9-]*$/.test(tag) ? tag : "div");
const escapeText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (value: string) => escapeText(value).replace(/"/g, "&quot;");

interface Writer {
  open(node: DomNode, root: boolean): string;
  close(tag: string): string;
  text(value: string): string;
  omitted(count: number): string;
}

function write(nodes: readonly DomNode[], rootId: string, writer: Writer): string {
  const tree = subtree(nodes, rootId);
  if (!tree) return "";
  const lines: string[] = [];
  let emitted = 0;
  const visit = (node: DomNode, depth: number) => {
    emitted++;
    const pad = "  ".repeat(depth);
    const tag = safeTag(node.tag);
    const kids = depth < MAX_DEPTH ? (tree.children.get(node.id) ?? []) : [];
    const text = (kids.length ? node.ownText : node.text)?.trim();
    if (VOID.has(tag)) {
      lines.push(pad + writer.open(node, node === tree.root));
      return;
    }
    if (!kids.length) {
      lines.push(`${pad}${writer.open(node, node === tree.root)}${text ? writer.text(text) : ""}${writer.close(tag)}`);
      return;
    }
    lines.push(pad + writer.open(node, node === tree.root));
    if (text) lines.push(`${pad}  ${writer.text(text)}`);
    for (const [index, child] of kids.entries()) {
      if (emitted >= MAX_NODES) {
        lines.push(`${pad}  ${writer.omitted(kids.length - index)}`);
        break;
      }
      visit(child, depth + 1);
    }
    lines.push(pad + writer.close(tag));
  };
  visit(tree.root, 0);
  return lines.join("\n");
}

/** HTML for the selected subtree; only the root carries inspected styles. */
export function toHtml(nodes: readonly DomNode[], rootId: string, styles?: ComputedNodeStyles): string {
  const declarations = styleDeclarations(styles).map(([key, value]) => `${cssName(key)}: ${value}`).join("; ");
  return write(nodes, rootId, {
    open: (node, root) => {
      const tag = safeTag(node.tag);
      const id = node.nodeId ? ` data-design-id="${escapeAttribute(node.nodeId)}"` : "";
      const style = root && declarations ? ` style="${escapeAttribute(declarations)}"` : "";
      return `<${tag}${id}${style}>`;
    },
    close: (tag) => `</${tag}>`,
    text: escapeText,
    omitted: (count) => localized("<!-- ещё %1 элементов не показано -->", count),
  });
}

/** JSX for the same subtree, with a camel-cased style object. */
export function toJsx(nodes: readonly DomNode[], rootId: string, styles?: ComputedNodeStyles): string {
  const declarations = styleDeclarations(styles).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ");
  return write(nodes, rootId, {
    open: (node, root) => {
      const tag = safeTag(node.tag);
      const id = node.nodeId ? ` data-design-id=${JSON.stringify(node.nodeId)}` : "";
      const style = root && declarations ? ` style={{ ${declarations} }}` : "";
      return VOID.has(tag) ? `<${tag}${id}${style} />` : `<${tag}${id}${style}>`;
    },
    close: (tag) => `</${tag}>`,
    text: (value) => (/[{}<>&"'`]/.test(value) ? `{${JSON.stringify(value)}}` : value),
    omitted: (count) => localized("{/* ещё %1 элементов не показано */}", count),
  });
}
