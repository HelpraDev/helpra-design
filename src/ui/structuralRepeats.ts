import { localized } from "./localizedCopy.js";
import { findElementsInputSchema, type FindElementsInput, type FindElementsOutput } from "../contracts/find-elements.js";
import type { DomNode } from "../contracts/render.js";

/** Pending backend operation; the identity advertises it once registered. */
export const FIND_ELEMENTS = "design_find_elements" as const;
export const REPEAT_PAGE_SIZE = 100;
const TEXT_LIMIT = 200;
const WARNING_LIMIT = 5;
/** Only a missing or unsupported operation is "not available"; every other failure is an error. */
const UNAVAILABLE = new Set(["unknown_operation", "not_implemented", "operation_forbidden"]);

export function repeatsUnavailable(code: string): boolean {
  return UNAVAILABLE.has(code);
}

const validSelector = (selector: string) => findElementsInputSchema.shape.selector.safeParse(selector).success;

/** One compound selector: the tag plus the authored design ID when the grammar accepts it. */
export function repeatSelector(node: Pick<DomNode, "tag" | "nodeId">): string | undefined {
  const tag = node.tag.toLowerCase();
  if (!/^[a-z][a-z0-9-]*$/.test(tag)) return undefined;
  const withId = node.nodeId ? `${tag}[data-design-id="${node.nodeId}"]` : undefined;
  if (withId && validSelector(withId)) return withId;
  return validSelector(tag) ? tag : undefined;
}

/** Text narrows anonymous elements; whitespace folds the same way the service compares it. */
export function repeatText(node: Pick<DomNode, "text" | "ownText">): string | undefined {
  const source = node.ownText?.trim() ? node.ownText : node.text;
  const folded = source.replace(/\s+/g, " ").trim();
  if (!folded) return undefined;
  let end = Math.min(folded.length, TEXT_LIMIT);
  // Never split a surrogate pair.
  if (end < folded.length && /[\uD800-\uDBFF]/.test(folded.charAt(end - 1))) end--;
  return folded.slice(0, end).trim() || undefined;
}

/** Finds the saved source element for the selection on its own artboard. */
export function locateInput(
  node: Pick<DomNode, "tag" | "nodeId" | "text" | "ownText">,
  scope: { workingCopyId: string; contentRevision: string; artboardId: string },
): FindElementsInput | null {
  const selector = repeatSelector(node);
  const text = node.nodeId && selector?.includes("[") ? undefined : repeatText(node);
  if (!selector || (!selector.includes("[") && !text)) return null;
  const input = {
    workingCopyId: scope.workingCopyId,
    contentRevision: scope.contentRevision,
    selector,
    ...(text ? { text } : {}),
    scope: { artboardId: scope.artboardId },
    limit: 5,
  };
  return findElementsInputSchema.safeParse(input).success ? input : null;
}

/** The authored design ID in a selector hint, when the hint names one. */
export function designIdFromHint(hint: string): string | undefined {
  const match = /\[data-design-id=(?:"([^"]*)"|'([^']*)'|([A-Za-z_][\w-]*))\]/.exec(hint);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? undefined;
}

export interface RepeatOccurrence {
  artboardId: string;
  sourcePath: string;
  selectorHint: string;
  textSnippet: string;
  designId?: string;
}
export interface RepeatDiagnostics {
  coverage: { complete: boolean; known: number; unknown: number };
  warnings: string[];
}
export interface RepeatResult {
  workingCopyId: string;
  contentRevision: string;
  structuralHash: string;
  total: number;
  /** Several structures matched the selection; the first source occurrence was used. */
  ambiguous: boolean;
  occurrences: RepeatOccurrence[];
  nextCursor?: string;
  coverage: { complete: boolean; known: number; unknown: number };
  warnings: string[];
}

function occurrences(page: FindElementsOutput, structuralHash: string): RepeatOccurrence[] {
  return page.matches
    .filter((match) => match.structuralHash === structuralHash)
    .map((match) => {
      const designId = designIdFromHint(match.selectorHint);
      return {
        artboardId: match.artboardId,
        sourcePath: match.sourcePath,
        selectorHint: match.selectorHint,
        textSnippet: match.textSnippet,
        ...(designId ? { designId } : {}),
      };
    });
}

function warningsOf(page: FindElementsOutput, previous: readonly string[] = []): string[] {
  const messages = [...previous, ...page.coverage.warnings.map((item) => item.message), ...page.warnings.map((item) => item.message)];
  return [...new Set(messages)].slice(0, WARNING_LIMIT);
}

/** Preserves coverage and bounded warnings even when no element matched the locate query. */
export function repeatDiagnostics(page: FindElementsOutput): RepeatDiagnostics {
  return {
    coverage: { complete: page.coverage.complete, known: page.coverage.known, unknown: page.coverage.unknown },
    warnings: warningsOf(page),
  };
}

/** First page of the project-wide cluster for the located source element. */
export function startRepeats(located: FindElementsOutput, cluster: FindElementsOutput): RepeatResult | null {
  const first = located.matches[0];
  if (!first) return null;
  return {
    workingCopyId: cluster.workingCopyId,
    contentRevision: cluster.contentRevision,
    structuralHash: first.structuralHash,
    total: cluster.total,
    ambiguous: new Set(located.matches.map((match) => match.structuralHash)).size > 1,
    occurrences: occurrences(cluster, first.structuralHash),
    ...(cluster.nextCursor ? { nextCursor: cluster.nextCursor } : {}),
    coverage: { complete: cluster.coverage.complete, known: cluster.coverage.known, unknown: cluster.coverage.unknown },
    warnings: warningsOf(cluster),
  };
}

/** Continuation input bound to the same revision, filter and cursor. */
export function nextPageInput(result: RepeatResult): FindElementsInput | null {
  if (!result.nextCursor) return null;
  return {
    workingCopyId: result.workingCopyId,
    contentRevision: result.contentRevision,
    structuralHash: result.structuralHash,
    cursor: result.nextCursor,
    limit: REPEAT_PAGE_SIZE,
  };
}

/** Appends one continuation page; a different revision cannot be merged. */
export function mergeRepeats(result: RepeatResult, page: FindElementsOutput): RepeatResult {
  if (page.contentRevision !== result.contentRevision || page.workingCopyId !== result.workingCopyId)
    throw new Error(localized("Ревизия проекта изменилась. Повторите поиск повторов."));
  const { nextCursor: _previous, ...rest } = result;
  return {
    ...rest,
    total: page.total,
    occurrences: [...result.occurrences, ...occurrences(page, result.structuralHash)],
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    coverage: {
      complete: result.coverage.complete && page.coverage.complete,
      known: Math.max(result.coverage.known, page.coverage.known),
      unknown: Math.max(result.coverage.unknown, page.coverage.unknown),
    },
    warnings: warningsOf(page, result.warnings),
  };
}

const foldWhitespace = (value: string) => value.replace(/\s+/g, " ").trim();
const SNIPPET_LIMIT = 240;
/** Preview DOM rows clip raw text at 500 UTF-16 units (499 to preserve a surrogate pair). */
const PREVIEW_TEXT_CLIP = 499;

/** Computes the exact snippet form emitted by design_find_elements (folded, 240-unit cap, safe surrogate cut). */
function expectedSnippet(text: string): string {
  const folded = foldWhitespace(text);
  if (folded.length <= SNIPPET_LIMIT) return folded;
  let end = SNIPPET_LIMIT;
  if (/[\uD800-\uDBFF]/.test(folded.charAt(end - 1))) end--;
  return folded.slice(0, end).trimEnd();
}

/**
 * Resolves an occurrence to a live DOM node only when uniquely proven on a complete tree:
 * authored design ID matches exactly; anonymous occurrences require a complete tree and a single
 * matching live node, refusing whenever any same-tag node's raw 500-unit text clip could hide text
 * that matches the server snippet.
 */
export function matchRepeatNode(
  nodes: readonly DomNode[],
  occurrence: Pick<RepeatOccurrence, "designId" | "selectorHint" | "textSnippet">,
  options: { treeTruncated?: boolean } = {},
): DomNode | null {
  if (occurrence.designId)
    return nodes.find((node) => node.nodeId === occurrence.designId) ?? null;
  if (options.treeTruncated) return null;
  const tag = /^([a-z][a-z0-9-]*)/i.exec(occurrence.selectorHint)?.[1]?.toLowerCase();
  const snippet = foldWhitespace(occurrence.textSnippet);
  if (!tag || !snippet) return null;
  const proven: DomNode[] = [];
  for (const node of nodes) {
    if (node.tag.toLowerCase() !== tag) continue;
    const possiblyClipped = node.text.length >= PREVIEW_TEXT_CLIP;
    const raw = possiblyClipped ? node.text.replace(/[\uD800-\uDBFF]$/, "") : node.text;
    const folded = foldWhitespace(raw);
    if (possiblyClipped && folded.length <= SNIPPET_LIMIT) {
      // Raw 500-unit clipping could hide trailing text that changes or completes this snippet.
      if (snippet.startsWith(folded) || expectedSnippet(raw) === snippet) return null;
      continue;
    }
    if (expectedSnippet(raw) === snippet) proven.push(node);
  }
  return proven.length === 1 ? (proven[0] ?? null) : null;
}

export interface RepeatGroup {
  artboardId: string;
  current: boolean;
  occurrences: RepeatOccurrence[];
}

/** Occurrences grouped by artboard in result order. */
export function groupRepeats(result: RepeatResult, currentArtboardId: string): RepeatGroup[] {
  const groups = new Map<string, RepeatGroup>();
  for (const occurrence of result.occurrences) {
    const group = groups.get(occurrence.artboardId) ?? { artboardId: occurrence.artboardId, current: occurrence.artboardId === currentArtboardId, occurrences: [] };
    group.occurrences.push(occurrence);
    groups.set(occurrence.artboardId, group);
  }
  return [...groups.values()];
}
