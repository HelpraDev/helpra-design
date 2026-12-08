import { listRecentsOutputSchema, newestRecents, readStoredRecents, recentItemKey, type ListRecentsOutput, type RecentCanvasItem, type RecentItem } from '../contracts/recents.js';
import type { WorkingCopy } from './homeModels.js';

export function readLegacyRecents(copies: WorkingCopy[]): RecentItem[] {
  const key = 'helpra-design-recents';
  try {
    const stored = localStorage.getItem(key);
    if (!stored) return [];
    const projects = new Map(copies.map(copy => [copy.workingCopyId, copy.projectId]));
    const canvases = new Map(copies.map(copy => [copy.workingCopyId, copy.canvases]));
    const items = newestRecents(readStoredRecents(JSON.parse(stored), projects).filter(item => {
      if (item.kind === 'design_system') return true;
      return canvases.get(item.workingCopyId)?.some(canvas => canvas.id === item.canvasId) ?? true;
    }));
    const cleaned = JSON.stringify(items);
    if (cleaned !== stored) localStorage.setItem(key, cleaned);
    return items;
  } catch {
    return [];
  }
}

export function mergeHomeRecents(
  server: ListRecentsOutput | undefined,
  legacy: readonly RecentItem[],
  availableSystems: ReadonlySet<string>,
): RecentItem[] {
  const unavailableSystems = new Set(server?.unavailableSystemIds);
  const confirmed = server?.items ?? [];
  const confirmedKeys = new Set(confirmed.map(recentItemKey));
  const fallback = legacy.filter(item => !confirmedKeys.has(recentItemKey(item)) &&
    (item.kind !== 'design_system' || availableSystems.has(item.systemId) && !unavailableSystems.has(item.systemId)));
  return newestRecents([...confirmed, ...fallback]);
}

export function reconcileRecentHistory(history: ListRecentsOutput, previous: unknown): ListRecentsOutput {
  if (!history.unverifiedSystemIds?.length && !history.unverifiedCanvases?.length) return history;
  const unverifiedSystems = new Set(history.unverifiedSystemIds);
  for (const id of history.unavailableSystemIds ?? []) unverifiedSystems.delete(id);
  const confirmed = new Set(history.items.map(recentItemKey));
  const cached = listRecentsOutputSchema.safeParse(previous).data?.items ?? [];
  const retained = cached.filter(item => {
    if (confirmed.has(recentItemKey(item))) return false;
    if (item.kind === 'design_system') return unverifiedSystems.has(item.systemId);
    return history.unverifiedCanvases?.some(canvas => canvas.projectId === item.projectId &&
      canvas.workingCopyId === item.workingCopyId && canvas.canvasId === item.canvasId && canvas.pageId === item.pageId) ?? false;
  });
  return { ...history, items: newestRecents([...history.items, ...retained]) };
}

export function confirmCanvasVisit(history: ListRecentsOutput | undefined, item: RecentCanvasItem): ListRecentsOutput {
  return { ...history, items: newestRecents([item, ...(history?.items ?? [])]) };
}
