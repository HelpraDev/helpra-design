import { localized } from "./localizedCopy.js";
import { DesignClient } from "./api.js";
import { z } from "zod";
import { contextSchema, type Topology } from "./models.js";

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
): Promise<LoadedTopology> {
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
  const recordMetadata = (context: z.infer<typeof contextSchema>) => {
    for (const sketch of context.sketchArtboards ?? []) emptySketchIds.add(sketch.artboardId);
    if (context.reviewSequence === undefined) return;
    for (const { value } of context.topology?.artboards ?? []) approvalSequences.set(value.id, context.reviewSequence);
  };
  const loaded = () => ({ ...first, topology: {
    canvases: [...topology.canvases], pages: [...topology.pages], artboards: [...topology.artboards], emptySketchIds: [...emptySketchIds],
  }, approvalSequences });
  recordMetadata(first);
  onProgress?.(loaded());
  let cursor = first.nextCursor;
  const cursors = new Set<string>();
  while (cursor) {
    if (cursors.has(cursor))
      throw new Error(localized("Не удалось получить следующую часть структуры."));
    cursors.add(cursor);
    const next = await client.operation(
      "design_get_context",
      { workingCopyId, detail: "topology", limit: 200, cursor, ...view },
      contextSchema,
      signal,
    );
    if (!next.topology || next.contentRevision !== first.contentRevision || next.workingCopyId !== workingCopyId || next.projectId !== first.projectId)
      throw new Error(
        localized("Структура изменилась во время загрузки. Обновите проект."),
      );
    topology.canvases.push(...next.topology.canvases);
    topology.pages.push(...next.topology.pages);
    topology.artboards.push(...next.topology.artboards);
    recordMetadata(next);
    cursor = next.nextCursor;
    onProgress?.(loaded());
  }
  return loaded();
}
