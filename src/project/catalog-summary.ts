import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { artboardSchema, canvasSchema, pageSchema } from '../contracts/project.js';
import type { DesignSystemRegistryEntry, Manifest, ProjectTopology, RegistryEntry } from '../contracts/project.js';
import type { ProjectCanvasSummary } from '../contracts/operations.js';
import type { RecentItem, TouchRecentInput } from '../contracts/recents.js';
import { parseDescriptor } from './format.js';
import type { LocalRecents } from './recents.js';

export interface ProjectCatalogSummary {
  manifest: Manifest;
  canvases: ProjectCanvasSummary[];
  pendingApprovalCount: number;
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

async function readJsonDescriptor<T>(
  readBytes: (relativePath: string) => Promise<Uint8Array>,
  file: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const bytes = await readBytes(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new DesignError('invalid_input', `Project descriptor "${file}" is invalid JSON`);
  }
  return parseDescriptor(parsed, file, schema);
}

export async function readProjectCatalogSummary(
  manifest: Manifest,
  readBytes: (relativePath: string) => Promise<Uint8Array>,
): Promise<ProjectCatalogSummary> {
  const canvases: ProjectCanvasSummary[] = [];
  for (const canvasPath of manifest.canvases) {
    const canvas = await readJsonDescriptor(readBytes, canvasPath, canvasSchema);
    let pageCount = 0;
    let artboardCount = 0;
    let pendingApprovalCount = 0;
    for (const pagePath of canvas.pagePaths) {
      const page = await readJsonDescriptor(readBytes, pagePath, pageSchema);
      pageCount += 1;
      for (const artboardPath of page.artboardPaths) {
        const artboard = await readJsonDescriptor(readBytes, artboardPath, artboardSchema);
        artboardCount += 1;
        if (artboard.approval?.status === 'pending_approval') pendingApprovalCount += 1;
      }
    }
    canvases.push({
      id: canvas.id,
      name: canvas.name,
      pageCount,
      artboardCount,
      pendingApprovalCount,
    });
  }
  const pendingApprovalCount = canvases.reduce((sum, item) => sum + item.pendingApprovalCount, 0);
  return { manifest, canvases, pendingApprovalCount };
}

export async function listValidatedRecents(
  recents: LocalRecents,
  copies: RegistryEntry[],
  systems: DesignSystemRegistryEntry[],
  summarize: (workingCopyId: string) => Promise<ProjectCatalogSummary>,
  limit = 12,
): Promise<RecentItem[]> {
  const validCopies = new Set(copies.map((entry) => entry.workingCopyId));
  const validSystems = new Map(systems.map((entry) => [entry.systemId, entry]));
  const summaryCache = new Map<string, ProjectCatalogSummary | null>();
  const results: RecentItem[] = [];
  for (const item of recents.list()) {
    if (item.kind === 'design_system') {
      const system = validSystems.get(item.systemId);
      if (!system) continue;
      results.push({ ...item, name: system.name });
    } else {
      if (!validCopies.has(item.workingCopyId)) continue;
      let summary = summaryCache.get(item.workingCopyId);
      if (summary === undefined) {
        try { summary = await summarize(item.workingCopyId); } catch { summary = null; }
        summaryCache.set(item.workingCopyId, summary);
      }
      if (!summary) continue;
      const canvas = summary.canvases.find((c) => c.id === item.canvasId);
      if (!canvas) continue;
      results.push({
        ...item,
        projectId: summary.manifest.projectId,
        projectName: summary.manifest.name,
        canvasName: canvas.name,
        pageCount: canvas.pageCount,
        artboardCount: canvas.artboardCount,
        ...(summary.manifest.designSystemRef?.systemId ? { designSystemId: summary.manifest.designSystemRef.systemId } : {}),
      });
    }
    if (results.length >= limit) break;
  }
  return results;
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
  const canvas = summary.canvases.find((item) => item.id === input.canvasId);
  if (!canvas) throw new DesignError('missing_reference', 'Canvas does not exist in this project');
  return recents.touch({
    kind: 'canvas',
    workingCopyId: input.workingCopyId,
    projectId: summary.manifest.projectId,
    projectName: summary.manifest.name,
    canvasId: canvas.id,
    canvasName: canvas.name,
    openedAt,
    pageCount: canvas.pageCount,
    artboardCount: canvas.artboardCount,
    ...(summary.manifest.designSystemRef?.systemId ? { designSystemId: summary.manifest.designSystemRef.systemId } : {}),
  });
}
