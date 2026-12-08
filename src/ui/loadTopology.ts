import { localized } from "./localizedCopy.js";
import { ApiError } from "./ApiError.js";
import { DesignClient } from "./api.js";
import { z } from "zod";
import { contextSchema, type Topology } from "./models.js";
import type { Diagnostic } from "../contracts/common.js";

export type LoadedTopology = z.infer<typeof contextSchema> & {
  topology: Topology;
  approvalSequences: ReadonlyMap<string, number>;
};

export async function loadTopology(
  client: DesignClient,
  workingCopyId: string,
  signal?: AbortSignal,
  onProgress?: (context: LoadedTopology) => void,
  navigationArtboardId?: string,
): Promise<LoadedTopology | undefined> {
  let partial: LoadedTopology | undefined;
  const record = (context: LoadedTopology) => {
    partial = context;
    onProgress?.(context);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await readTopology(client, workingCopyId, signal, record, navigationArtboardId); }
    catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'source_conflict' || signal?.aborted) throw error;
    }
  }
  return partial && { ...partial, nextCursor: undefined, topologyIncomplete: true };
}

async function readTopology(client: DesignClient, workingCopyId: string, signal?: AbortSignal,
  onProgress?: (context: LoadedTopology) => void, navigationArtboardId?: string): Promise<LoadedTopology> {
  const view = client.identity?.mode === 'server' ? { topologyView: 'compact' } : {};
  const readFirst = () => client.operation(
    "design_get_context",
    { workingCopyId, detail: "topology", limit: 200, ...view, ...(navigationArtboardId ? { navigationArtboardId } : {}) },
    contextSchema,
    signal,
  );
  let first = await readFirst();
  if (first.workingCopyId === workingCopyId && first.topology && client.can("design_ensure_project_canvas") &&
    (!first.topology.canvases.length || first.topology.canvases.some(({ value }) => !value.pagePaths.length))) {
    await client.operation("design_ensure_project_canvas", { workingCopyId }, z.object({ initialized: z.boolean() }), signal);
    first = await readFirst();
  }
  if (first.workingCopyId !== workingCopyId) throw new Error(localized("Структура относится к другой рабочей копии."));
  if (!first.topology) throw new Error(localized("Структура холстов недоступна."));
  const topology = {
    canvases: [...first.topology.canvases],
    pages: [...first.topology.pages],
    artboards: [...first.topology.artboards],
  };
  const emptySketchIds = new Set<string>();
  const approvalSequences = new Map<string, number>();
  const warnings = new Map<string, Diagnostic>();
  const coverageWarnings = new Map<string, Diagnostic>();
  const addWarnings = (into: Map<string, Diagnostic>, items: readonly Diagnostic[] = []) => {
    for (const item of items) into.set(JSON.stringify([item.code, item.path, item.targetId, item.pointer, item.message]), item);
  };
  const recordMetadata = (context: z.infer<typeof contextSchema>) => {
    addWarnings(warnings, context.warnings);
    addWarnings(coverageWarnings, context.coverage?.warnings);
    for (const sketch of context.sketchArtboards ?? []) emptySketchIds.add(sketch.artboardId);
    if (context.reviewSequence === undefined) return;
    for (const { value } of context.topology?.artboards ?? []) approvalSequences.set(value.id, context.reviewSequence);
  };
  const loaded = () => ({ ...first, warnings: [...warnings.values()],
    coverage: first.coverage && { ...first.coverage, warnings: [...coverageWarnings.values()] }, topology: {
    canvases: [...topology.canvases], pages: [...topology.pages], artboards: [...topology.artboards], emptySketchIds: [...emptySketchIds],
  }, approvalSequences });
  recordMetadata(first);
  let cursor = first.nextCursor;
  let incomplete = first.topologyIncomplete;
  if (cursor || incomplete) onProgress?.(loaded());
  const cursors = new Set<string>();
  while (cursor || incomplete && client.editorTopology) {
    if (cursor && cursors.has(cursor))
      throw new Error(localized("Не удалось получить следующую часть структуры."));
    if (cursor) cursors.add(cursor);
    const offset = topology.canvases.length + topology.pages.length + topology.artboards.length;
    const next = await (cursor ? client.operation(
      "design_get_context",
      { workingCopyId, detail: "topology", limit: 200, cursor, ...view },
      contextSchema,
      signal,
    ) : client.editorTopology?.({ workingCopyId, contentRevision: first.contentRevision, offset }, contextSchema, signal) ?? Promise.resolve(undefined));
    if (!next) return { ...loaded(), topologyIncomplete: true };
    if (next.contentRevision !== first.contentRevision)
      throw new ApiError("source_conflict", localized("Структура изменилась во время загрузки. Обновите проект."));
    if (!next.topology || next.visibilityVersion !== first.visibilityVersion ||
      next.workingCopyId !== workingCopyId || next.projectId !== first.projectId)
      throw new Error(
        localized("Структура изменилась во время загрузки. Обновите проект."),
      );
    topology.canvases.push(...next.topology.canvases);
    topology.pages.push(...next.topology.pages);
    topology.artboards.push(...next.topology.artboards);
    recordMetadata(next);
    cursor = next.nextCursor;
    incomplete = next.topologyIncomplete;
    if (cursor || incomplete) onProgress?.(loaded());
  }
  return { ...loaded(), topologyIncomplete: incomplete };
}
