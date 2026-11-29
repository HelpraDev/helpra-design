import { localized } from "../localizedCopy.js";
import type { ArtboardTransitionsPatch, ScreenTransition } from "../../contracts/screen-transition.js";
import type { Artboard } from "../../contracts/project.js";
import type { DomNode, PreviewTransitionRule } from "../../contracts/render.js";
import type { Topology } from "../models.js";

export interface TransitionHistoryEntry {
  artboardId: string;
  artboardName: string;
  canvasId: string;
  pageId: string;
}

export interface TargetArtboardOption {
  artboardId: string;
  artboardName: string;
  pageId: string;
  pageName: string;
  canvasId: string;
  canvasName: string;
  width: number;
  height: number;
}

export interface TargetArtboardGroup {
  key: string;
  canvasId: string;
  canvasName: string;
  pageId: string;
  pageName: string;
  label: string;
  artboards: TargetArtboardOption[];
}

export interface SelectionTransitionMeta {
  selector?: string;
  declarativeTarget?: string;
  matchedTransitionId?: string;
}

export type TransitionOverrides = ReadonlyMap<string, readonly ScreenTransition[]>;

const MAX_HISTORY_ENTRIES = 50;

export function frameTransitions(
  artboard: Artboard,
  overrides?: TransitionOverrides,
): readonly ScreenTransition[] {
  const override = overrides?.get(artboard.id);
  return override ?? artboard.transitions ?? [];
}

export function patchTopologyTransitions(
  topology: Topology,
  patches: readonly ArtboardTransitionsPatch[],
): Topology {
  if (!patches.length) return topology;
  const byId = new Map(patches.map((item) => [item.artboardId, item.transitions]));
  let changed = false;
  const artboards = topology.artboards.map((entry) => {
    const nextList = byId.get(entry.value.id);
    if (!nextList) return entry;
    changed = true;
    const nextValue: Artboard = { ...entry.value };
    if (nextList.length > 0) nextValue.transitions = nextList;
    else delete nextValue.transitions;
    return { path: entry.path, value: nextValue };
  });
  return changed ? { canvases: topology.canvases, pages: topology.pages, artboards } : topology;
}

export function buildArtboardNameMap(topology: Topology): Record<string, string> {
  const map: Record<string, string> = {};
  for (const { value } of topology.artboards) {
    map[value.id] = value.name;
  }
  return map;
}

export function buildPreviewTransitionRules(
  artboard: Artboard,
  artboardNames: Readonly<Record<string, string>>,
  overrides?: TransitionOverrides,
): PreviewTransitionRule[] {
  return frameTransitions(artboard, overrides).map((transition) => ({
    id: transition.id,
    ...(transition.nodeId ? { nodeId: transition.nodeId } : {}),
    ...(transition.instanceId ? { instanceId: transition.instanceId } : {}),
    ...(transition.selector ? { selector: transition.selector } : {}),
    targetArtboardId: transition.targetArtboardId,
    targetName: artboardNames[transition.targetArtboardId] ?? transition.targetArtboardId,
    ...(transition.label ? { label: transition.label } : {}),
  }));
}

export function resolveSelectedNodeTransition(
  transitions: readonly ScreenTransition[],
  node: DomNode | null,
  ancestors: readonly DomNode[],
  meta?: SelectionTransitionMeta | null,
): ScreenTransition | null {
  if (!node || !transitions.length) return null;
  if (meta?.matchedTransitionId) {
    const byId = transitions.find((item) => item.id === meta.matchedTransitionId);
    if (byId) return byId;
  }
  if (node.nodeId) {
    const exact = transitions.find(
      (item) =>
        item.nodeId === node.nodeId &&
        (item.instanceId === undefined || item.instanceId === node.instanceId),
    );
    if (exact) return exact;
  }
  if (meta?.selector) {
    const bySelector = transitions.find((item) => !item.nodeId && item.selector === meta.selector);
    if (bySelector) return bySelector;
  }
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const parent = ancestors[i];
    if (!parent?.nodeId) continue;
    const inherited = transitions.find(
      (item) =>
        item.nodeId === parent.nodeId &&
        (item.instanceId === undefined || item.instanceId === parent.instanceId),
    );
    if (inherited) return inherited;
  }
  return null;
}

export function groupTargetArtboards(
  topology: Topology,
  excludeArtboardId: string | undefined,
  query: string,
): TargetArtboardGroup[] {
  const canvasesById = new Map(topology.canvases.map(({ value }) => [value.id, value]));
  const pagesById = new Map(topology.pages.map(({ value }) => [value.id, value]));
  const normalized = query.trim().toLowerCase();

  const sorted = [...topology.artboards]
    .filter(({ value }) => value.id !== excludeArtboardId)
    .sort((left, right) => {
      const lp = pagesById.get(left.value.pageId);
      const rp = pagesById.get(right.value.pageId);
      const lc = lp ? canvasesById.get(lp.canvasId) : undefined;
      const rc = rp ? canvasesById.get(rp.canvasId) : undefined;
      const canvasDelta = (lc?.order ?? 0) - (rc?.order ?? 0);
      if (canvasDelta !== 0) return canvasDelta;
      const pageDelta = (lp?.order ?? 0) - (rp?.order ?? 0);
      if (pageDelta !== 0) return pageDelta;
      return left.value.order - right.value.order;
    });

  const groups = new Map<string, TargetArtboardGroup>();
  for (const { value: board } of sorted) {
    const page = pagesById.get(board.pageId);
    const canvas = page ? canvasesById.get(page.canvasId) : undefined;
    const canvasId = canvas?.id ?? "";
    const canvasName = canvas?.name ?? "";
    const pageId = page?.id ?? board.pageId;
    const pageName = page?.name ?? "";
    if (normalized) {
      const hay = [board.name, board.id, pageName, canvasName];
      if (!hay.some((part) => part.toLowerCase().includes(normalized))) continue;
    }
    const key = `${canvasId}:${pageId}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        canvasId,
        canvasName,
        pageId,
        pageName,
        label: canvasName && pageName ? `${canvasName} · ${pageName}` : canvasName || pageName || localized("Экраны"),
        artboards: [],
      };
      groups.set(key, group);
    }
    group.artboards.push({
      artboardId: board.id,
      artboardName: board.name,
      pageId,
      pageName,
      canvasId,
      canvasName,
      width: board.viewport.width,
      height: board.viewport.height,
    });
  }
  return [...groups.values()];
}

export function artboardLocationLabel(topology: Topology, artboardId: string): string {
  const board = topology.artboards.find(({ value }) => value.id === artboardId)?.value;
  if (!board) return "";
  const page = topology.pages.find(({ value }) => value.id === board.pageId)?.value;
  const canvas = page ? topology.canvases.find(({ value }) => value.id === page.canvasId)?.value : undefined;
  if (canvas?.name && page?.name) return `${canvas.name} · ${page.name}`;
  return page?.name || canvas?.name || "";
}

export function pushTransitionHistory(
  history: readonly TransitionHistoryEntry[],
  entry: TransitionHistoryEntry,
  max = MAX_HISTORY_ENTRIES,
): TransitionHistoryEntry[] {
  const top = history.at(-1);
  if (top && top.artboardId === entry.artboardId) return [...history];
  const next = [...history, entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

export function popTransitionHistory(
  history: readonly TransitionHistoryEntry[],
): { previous: TransitionHistoryEntry | null; rest: TransitionHistoryEntry[] } {
  if (!history.length) return { previous: null, rest: [] };
  return {
    previous: history[history.length - 1] ?? null,
    rest: history.slice(0, -1),
  };
}
