import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { DesignSystemRegistryEntry, Manifest, Page, ProjectTopology, RegistryEntry } from '../contracts/project.js';
import type { ProjectCanvasSummary } from '../contracts/operations.js';
import type { SnapshotTopology } from '../contracts/project-read.types.js';
import { recentItemKey, type RecentItem, type TouchRecentInput } from '../contracts/recents.js';
import type { ConcurrencyLimiter } from '../shared/concurrency.js';
import type { FileCache } from './file-cache.js';
import { isDesignSystemPath, isForbiddenSourcePath, isMissing, readProjectFile, resolveProjectPath } from './paths.js';
import { readTopologyDescriptors } from './snapshot-topology.js';
import type { LocalRecents } from './recents.js';

export interface ProjectCatalogSummary {
  manifest: Manifest;
  canvases: ProjectCanvasSummary[];
  pendingApprovalCount: number;
  updatedAt?: string | undefined;
  projectFolder?: string | undefined;
  selectableIds: ReadonlySet<string>;
  pageIds: ReadonlySet<string>;
  pagesById: ReadonlyMap<string, Page>;
}

export function summarizeTopologyCanvases(topology: ProjectTopology): {
  canvases: ProjectCanvasSummary[];
  pendingApprovalCount: number;
} {
  const pagesByCanvas = new Map<string, string[]>();
  for (const page of topology.pages) {
    const list = pagesByCanvas.get(page.value.canvasId) ?? [];
    list.push(page.value.id);
    pagesByCanvas.set(page.value.canvasId, list);
  }
  const artboardsByPage = new Map<string, { total: number; pending: number }>();
  for (const artboard of topology.artboards) {
    const stats = artboardsByPage.get(artboard.value.pageId) ?? { total: 0, pending: 0 };
    stats.total += 1;
    if (artboard.value.approval?.status === 'pending_approval') stats.pending += 1;
    artboardsByPage.set(artboard.value.pageId, stats);
  }
  const canvases: ProjectCanvasSummary[] = topology.canvases.map((canvas) => {
    const pageIds = pagesByCanvas.get(canvas.value.id) ?? [];
    let artboardCount = 0;
    let pendingApprovalCount = 0;
    for (const pageId of pageIds) {
      const stats = artboardsByPage.get(pageId);
      if (stats) {
        artboardCount += stats.total;
        pendingApprovalCount += stats.pending;
      }
    }
    return {
      id: canvas.value.id,
      name: canvas.value.name,
      pageCount: pageIds.length,
      artboardCount,
      pendingApprovalCount,
    };
  });
  const pendingApprovalCount = canvases.reduce((sum, item) => sum + item.pendingApprovalCount, 0);
  return { canvases, pendingApprovalCount };
}

export async function readLiveCatalogTopology(root: string, cache: FileCache, sharedLimiter: ConcurrencyLimiter) {
  const modified = new Map<string, number>();
  const read = <T>(file: string, key: string, parse: (content: string) => T) =>
    readProjectFile(root, file, {
      requireCanonicalRoot: true,
      memo: { cache, key },
      onStat: (_filename, stat) => {
        if (!stat) throw new DesignError('source_conflict', 'Catalog descriptor changed while it was being read', { path: file });
        modified.set(file, Math.round(Number(stat.mtimeNs) / 1e6));
      },
    }, bytes => parse(bytes.toString('utf8')));
  const source = await readTopologyDescriptors({
    readFile: file => read(file, 'catalog:raw', content => ({ content })),
    readDescriptor: (file, tag, parse) => read(file, `catalog:${tag}`, parse),
  }, { sharedLimiter });
  return { source, modified };
}

/** Catalog discovery stats explicit artboard inputs without opening the source or asset files. */
export async function liveCatalogUpdatedAt(root: string, { manifest, topology }: SnapshotTopology,
  modified: ReadonlyMap<string, number>,
  limit: ConcurrencyLimiter,
): Promise<string | undefined> {
  const descriptors = ['design.manifest.json', ...topology.canvases.map(row => row.path),
    ...topology.pages.map(row => row.path), ...topology.artboards.map(row => row.path)];
  let latest = -Infinity;
  for (const file of descriptors) latest = Math.max(latest, modified.get(file) ?? -Infinity);
  const inputs = [...new Set(['design.lock.json', ...topology.artboards.flatMap(({ value }) =>
    [value.entrypoint.path, ...(value.scenario.fixturePath ? [value.scenario.fixturePath] : [])])])];
  await Promise.all(inputs.map(file => limit(async () => {
    if (modified.has(file) || isForbiddenSourcePath(file) || file === 'exports' || file.startsWith('exports/') ||
      /\.(?:log|tmp|swp)$/.test(file) || manifest.designSystemRef && isDesignSystemPath(file)) return;
    try {
      const filename = await resolveProjectPath(root, file);
      if (filename !== path.join(root, file)) return;
      const stat = await lstat(filename);
      if (stat.isFile()) latest = Math.max(latest, stat.mtime.getTime());
    } catch (error) {
      // A missing or unsafe draft input cannot contribute to the catalog date.
      if (!(error instanceof DesignError) && !isMissing(error)) throw error;
    }
  })));
  return Number.isFinite(latest) ? new Date(latest).toISOString() : undefined;
}

export async function listValidatedRecents(
  recents: readonly RecentItem[],
  copies: RegistryEntry[],
  readSystem: (systemId: string) => Promise<{ name: string } | undefined>,
  summarize: (workingCopyId: string) => Promise<ProjectCatalogSummary>,
  limit?: number,
  onDeferred?: (item: RecentItem) => void,
): Promise<RecentItem[]> {
  const validCopies = new Set(copies.map((entry) => entry.workingCopyId));
  const summaryCache = new Map<string, ProjectCatalogSummary | 'missing' | 'deferred'>();
  const results = new Map<string, RecentItem>();
  for (const item of recents) {
    const key = recentItemKey(item);
    if (results.has(key)) continue;
    if (item.kind === 'design_system') {
      const system = await readSystem(item.systemId).catch(() => {
        onDeferred?.(item);
        return undefined;
      });
      if (!system) continue;
      results.set(key, { ...item, name: system.name });
    } else {
      if (!validCopies.has(item.workingCopyId)) continue;
      let summary = summaryCache.get(item.workingCopyId);
      if (summary === undefined) {
        try {
          summary = await summarize(item.workingCopyId);
        } catch (error) {
          // A descriptor read can fail midway through a concurrent change.
          summary = error instanceof DesignError && error.code === 'not_found' ? 'missing' : 'deferred';
        }
        summaryCache.set(item.workingCopyId, summary);
      }
      if (summary === 'deferred') onDeferred?.(item);
      if (typeof summary === 'string') continue;
      const canvas = recentCanvasLocation(summary, item.canvasId, item.pageId);
      if (!canvas) continue;
      const resolved = {
        ...item,
        projectId: summary.manifest.projectId,
        projectName: summary.manifest.name,
        ...canvas,
        ...(summary.manifest.designSystemRef?.systemId ? { designSystemId: summary.manifest.designSystemRef.systemId } : {}),
      };
      const resolvedKey = recentItemKey(resolved);
      if (!results.has(resolvedKey)) results.set(resolvedKey, resolved);
    }
    if (results.size === limit) break;
  }
  return [...results.values()];
}

export function recentCanvasLocation(summary: ProjectCatalogSummary, canvasId: string, pageId?: string) {
  const canvas = summary.canvases.find(item => item.id === canvasId);
  if (!canvas) return;
  const page = pageId && summary.pagesById.get(pageId);
  return {
    canvasId, canvasName: canvas.name, pageCount: canvas.pageCount, artboardCount: canvas.artboardCount,
    pageId: pageId === '*' ? pageId : page && page.canvasId === canvasId ? page.id : undefined,
    pageName: page && page.canvasId === canvasId ? page.name : undefined,
  };
}

export async function recordRecentVisit(
  recents: LocalRecents,
  input: TouchRecentInput,
  getDesignSystem: (systemId: string) => DesignSystemRegistryEntry,
  summarize: (workingCopyId: string) => Promise<ProjectCatalogSummary>,
): Promise<RecentItem> {
  const openedAt = new Date().toISOString();
  if (input.kind === 'design_system') {
    const system = getDesignSystem(input.systemId);
    return recents.touch({ kind: 'design_system', systemId: system.systemId, name: system.name, openedAt });
  }
  const summary = await summarize(input.workingCopyId);
  const canvas = recentCanvasLocation(summary, input.canvasId, input.pageId);
  if (!canvas) throw new DesignError('missing_reference', 'Canvas does not exist in this project');
  return recents.touch({
    kind: 'canvas',
    workingCopyId: input.workingCopyId,
    projectId: summary.manifest.projectId,
    projectName: summary.manifest.name,
    ...canvas,
    openedAt,
    ...(summary.manifest.designSystemRef?.systemId ? { designSystemId: summary.manifest.designSystemRef.systemId } : {}),
  });
}
