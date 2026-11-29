import { currentLanguage } from "../workbenchI18n.js";
import { localized } from "../localizedCopy.js";
import type {
  ArtboardApproval,
  ArtboardApprovalCounts,
  ArtboardApprovalItem,
  ArtboardApprovalStatus,
} from "../../contracts/artboard-approval.js";
import type { Artboard } from "../../contracts/project.js";
import type { Topology } from "../models.js";

export interface ApprovalSections {
  items: ArtboardApprovalItem[];
  pending: ArtboardApprovalItem[];
  inProgress: ArtboardApprovalItem[];
  rework: ArtboardApprovalItem[];
  approved: ArtboardApprovalItem[];
  counts: ArtboardApprovalCounts;
}

export const APPROVAL_STATUS_LABELS: Record<ArtboardApprovalStatus, string> = {
  get pending_approval() { return localized("Ожидает одобрения"); },
  get in_progress() { return localized("В работе"); },
  get needs_rework() { return localized("На переделку"); },
  get approved() { return localized("Одобрено"); },
};

export const APPROVAL_SECTION_TITLES: Record<ArtboardApprovalStatus, string> = {
  get pending_approval() { return localized("Ожидают одобрения"); },
  get in_progress() { return localized("В работе"); },
  get needs_rework() { return localized("На переделку"); },
  get approved() { return localized("Одобрено"); },
};

export function approvalStatusLabel(status: ArtboardApprovalStatus | null | undefined): string {
  return APPROVAL_STATUS_LABELS[status ?? "in_progress"];
}

export type ApprovalOverrides = ReadonlyMap<string, ArtboardApprovalItem> | ArtboardApprovalItem;

function overrideFor(artboardId: string, overrides?: ApprovalOverrides): ArtboardApprovalItem | undefined {
  if (!overrides) return undefined;
  if (overrides instanceof Map) return overrides.get(artboardId);
  return (overrides as ArtboardApprovalItem).artboardId === artboardId ? (overrides as ArtboardApprovalItem) : undefined;
}

export function frameApproval(artboard: Artboard, overrides?: ApprovalOverrides): ArtboardApproval | null {
  const matched = overrideFor(artboard.id, overrides);
  return matched ? matched.approval : (artboard.approval ?? null);
}

export function buildOptimisticApprovalItem(
  topology: Topology,
  artboardId: string,
  status: ArtboardApprovalStatus | null,
  note?: string,
): ArtboardApprovalItem | null {
  const entry = topology.artboards.find(({ value }) => value.id === artboardId);
  if (!entry) return null;
  const board = entry.value;
  const page = topology.pages.find(({ value }) => value.id === board.pageId)?.value;
  const canvas = page ? topology.canvases.find(({ value }) => value.id === page.canvasId)?.value : undefined;
  const trimmedNote = typeof note === "string" ? note.trim() : "";
  const approval: ArtboardApproval | null = status === null
    ? null
    : {
        status,
        updatedAt: new Date().toISOString(),
        updatedBy: "human",
        ...(trimmedNote ? { note: trimmedNote } : {}),
      };
  const pageName = page?.name ?? "";
  return {
    canvasId: canvas?.id ?? "",
    canvasName: canvas?.name ?? "",
    pageId: page?.id ?? board.pageId,
    pageName,
    pageTitle: pageName,
    artboardId: board.id,
    artboardName: board.name,
    title: board.name,
    x: board.position.x,
    y: board.position.y,
    width: board.viewport.width,
    height: board.viewport.height,
    status: approval?.status ?? "in_progress",
    explicitStatus: approval?.status ?? null,
    comment: approval?.note ?? null,
    updatedAt: approval?.updatedAt ?? null,
    updatedBy: approval?.updatedBy ?? null,
    approval,
  };
}

export function nextPendingArtboardId(
  pending: readonly Pick<ArtboardApprovalItem, "artboardId">[],
  approvedArtboardId: string,
): string | null {
  const index = pending.findIndex((item) => item.artboardId === approvedArtboardId);
  const remaining = index === -1
    ? pending
    : [...pending.slice(0, index), ...pending.slice(index + 1)];
  if (remaining.length === 0) return null;
  const nextIndex = index === -1 ? 0 : index % remaining.length;
  return remaining[nextIndex]?.artboardId ?? null;
}

export function patchTopologyApprovals(
  topology: Topology,
  updated: readonly { artboardId: string; approval?: Artboard['approval'] | null }[],
): Topology {
  if (!updated.length) return topology;
  const byId = new Map(updated.map((item) => [item.artboardId, item]));
  let changed = false;
  const artboards = topology.artboards.map((entry) => {
    const patch = byId.get(entry.value.id);
    if (!patch) return entry;
    changed = true;
    const nextValue: Artboard = { ...entry.value };
    if (patch.approval) nextValue.approval = patch.approval;
    else delete nextValue.approval;
    return { path: entry.path, value: nextValue };
  });
  return changed ? { canvases: topology.canvases, pages: topology.pages, artboards } : topology;
}

function compareByUpdatedDesc(left: ArtboardApprovalItem, right: ArtboardApprovalItem): number {
  const leftTime = left.updatedAt ? Date.parse(left.updatedAt) : -1;
  const rightTime = right.updatedAt ? Date.parse(right.updatedAt) : -1;
  const leftValid = Number.isFinite(leftTime) && leftTime >= 0;
  const rightValid = Number.isFinite(rightTime) && rightTime >= 0;
  if (leftValid && rightValid && leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  if (leftValid !== rightValid) return leftValid ? -1 : 1;
  return 0;
}

export function deriveApprovalSections(topology: Topology, overrides?: ApprovalOverrides): ApprovalSections {
  const canvasesById = new Map(topology.canvases.map(({ value }) => [value.id, value]));
  const pagesById = new Map(topology.pages.map(({ value }) => [value.id, value]));
  const sorted = [...topology.artboards].sort((left, right) => {
    const leftPage = pagesById.get(left.value.pageId);
    const rightPage = pagesById.get(right.value.pageId);
    const leftCanvas = leftPage ? canvasesById.get(leftPage.canvasId) : undefined;
    const rightCanvas = rightPage ? canvasesById.get(rightPage.canvasId) : undefined;
    const canvasDelta = (leftCanvas?.order ?? 0) - (rightCanvas?.order ?? 0);
    if (canvasDelta !== 0) return canvasDelta;
    const pageDelta = (leftPage?.order ?? 0) - (rightPage?.order ?? 0);
    if (pageDelta !== 0) return pageDelta;
    return left.value.order - right.value.order;
  });

  const items: ArtboardApprovalItem[] = sorted.map(({ value: board }) => {
    const page = pagesById.get(board.pageId);
    const canvas = page ? canvasesById.get(page.canvasId) : undefined;
    const approval = frameApproval(board, overrides);
    const pageName = page?.name ?? "";
    const status: ArtboardApprovalStatus = approval?.status ?? "in_progress";
    return {
      canvasId: canvas?.id ?? "",
      canvasName: canvas?.name ?? "",
      pageId: page?.id ?? board.pageId,
      pageName,
      pageTitle: pageName,
      artboardId: board.id,
      artboardName: board.name,
      title: board.name,
      x: board.position.x,
      y: board.position.y,
      width: board.viewport.width,
      height: board.viewport.height,
      status,
      explicitStatus: approval?.status ?? null,
      comment: approval?.note ?? null,
      updatedAt: approval?.updatedAt ?? null,
      updatedBy: approval?.updatedBy ?? null,
      approval,
    };
  });

  const pending: ArtboardApprovalItem[] = [];
  const inProgress: ArtboardApprovalItem[] = [];
  const rework: ArtboardApprovalItem[] = [];
  const approved: ArtboardApprovalItem[] = [];

  for (const item of items) {
    if (item.status === "pending_approval") pending.push(item);
    else if (item.status === "needs_rework") rework.push(item);
    else if (item.status === "approved") approved.push(item);
    else inProgress.push(item);
  }

  pending.sort(compareByUpdatedDesc);
  inProgress.sort(compareByUpdatedDesc);
  rework.sort(compareByUpdatedDesc);
  approved.sort(compareByUpdatedDesc);

  return {
    items,
    pending,
    inProgress,
    rework,
    approved,
    counts: {
      pending_approval: pending.length,
      in_progress: inProgress.length,
      needs_rework: rework.length,
      approved: approved.length,
      total: items.length,
    },
  };
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs = Date.now(),
  language = currentLanguage(),
): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return language === "en" ? "now" : "сейчас";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return language === "en" ? `${diffMin}m` : `${diffMin} мин`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return language === "en" ? `${diffHours}h` : `${diffHours} ч`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return language === "en" ? `${diffDays}d` : `${diffDays} дн`;
  try {
    return new Intl.DateTimeFormat(language === "en" ? "en-US" : "ru-RU", {
      day: "numeric",
      month: "short",
    }).format(new Date(parsed));
  } catch {
    return "";
  }
}

export function approvalSubtitle(item: ArtboardApprovalItem): string {
  const location = item.canvasName && item.pageName
    ? `${item.canvasName} · ${item.pageName}`
    : item.pageName || item.canvasName;
  const note = item.comment?.trim();
  if (note && item.pageName) return `${item.pageName} · ${note}`;
  if (note) return note;
  return location;
}
