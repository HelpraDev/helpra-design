import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { artboardSchema, canvasSchema, designLockSchema, manifestSchema, pageSchema, type ProjectTopology } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotReader, SnapshotTopology } from '../contracts/project-read.types.js';
import { parseDescriptor } from './format.js';

/** Topology needs saved descriptors, not a source usage index or unrelated source bytes. */
export async function readDescriptor<T>(reader: Pick<SnapshotReader, 'readFile'>, file: string, schema: z.ZodType<T>, budget?: ProjectReadBudget): Promise<T> {
  const { content } = await reader.readFile(file);
  const validate = (value: unknown) => parseDescriptor(value, file, schema);
  try {
    return budget ? budget.parseJson(content, validate) : validate(JSON.parse(content));
  } catch (error) {
    if (error instanceof SyntaxError) throw new DesignError('invalid_input', 'Saved descriptor is invalid JSON', { path: file });
    throw error;
  }
}

export async function readSnapshotTopology(reader: Pick<SnapshotReader, 'readFile'>, budget?: ProjectReadBudget): Promise<SnapshotTopology> {
 const read = <T>(file: string, schema: z.ZodType<T>) => readDescriptor(reader, file, schema, budget);
 const readMany = async <T>(paths: string[], schema: z.ZodType<T>) => {
  const result: { path: string; value: T }[] = [];
  // Bound descriptor I/O; every member still crosses the snapshot integrity boundary.
  for (let offset = 0; offset < paths.length; offset += 8) {
   result.push(...await Promise.all(paths.slice(offset, offset + 8).map(async (path) => ({ path, value: await read(path, schema) }))));
  }
  return result;
 };
 const manifest = await read('design.manifest.json', manifestSchema);
 await read('design.lock.json', designLockSchema);
 const topology: ProjectTopology = { canvases: [], pages: [], artboards: [] };
 const seenIds = new Set([manifest.projectId]);
 const seenPaths = new Set<string>();
 const unique = (id: string, file: string): void => {
  if (seenIds.has(id) || seenPaths.has(file)) throw new DesignError('duplicate_id', 'Descriptor ID or path is used more than once', { path: file, targetId: id });
  seenIds.add(id); seenPaths.add(file);
 };
 for (const canvasPath of manifest.canvases) {
  const canvas = await read(canvasPath, canvasSchema);
  unique(canvas.id, canvasPath);
  topology.canvases.push({ path: canvasPath, value: canvas });
  for (const pagePath of canvas.pagePaths) {
   const page = await read(pagePath, pageSchema);
   unique(page.id, pagePath);
   if (page.canvasId !== canvas.id) throw new DesignError('missing_reference', 'Page canvasId does not match its parent', { path: pagePath });
   topology.pages.push({ path: pagePath, value: page });
   for (const { path: artboardPath, value: artboard } of await readMany(page.artboardPaths, artboardSchema)) {
    unique(artboard.id, artboardPath);
    if (artboard.pageId !== page.id) throw new DesignError('missing_reference', 'Artboard pageId does not match its parent', { path: artboardPath });
    topology.artboards.push({ path: artboardPath, value: artboard });
   }
  }
 }
 return { manifest, topology };
}

/** Published navigation metadata: validate headers and only the requested saved rows.
 * Full topology and full export audits keep their original exhaustive path. */
export async function readSnapshotTopologyPage(reader: SnapshotReader, offset: number, limit: number): Promise<SnapshotTopology & { total: number }> {
 const manifest = await readDescriptor(reader, 'design.manifest.json', manifestSchema);
 await readDescriptor(reader, 'design.lock.json', designLockSchema);
 const topology: ProjectTopology = { canvases: [], pages: [], artboards: [] };
 const seenIds = new Set([manifest.projectId]), seenPaths = new Set<string>();
 const unique = (id: string, file: string) => {
  if (seenIds.has(id) || seenPaths.has(file)) throw new DesignError('duplicate_id', 'Descriptor ID or path is used more than once', { path: file, targetId: id });
  seenIds.add(id); seenPaths.add(file);
 };
 const boards: { path: string; pageId: string }[] = [];
 for (const file of manifest.canvases) {
  const value = await readDescriptor(reader, file, canvasSchema);
  unique(value.id, file);
  topology.canvases.push({ path: file, value: { ...value, extensions: undefined } });
  for (const pagePath of value.pagePaths) {
   const page = await readDescriptor(reader, pagePath, pageSchema);
   unique(page.id, pagePath);
   if (page.canvasId !== value.id) throw new DesignError('missing_reference', 'Page canvasId does not match its parent', { path: pagePath });
   topology.pages.push({ path: pagePath, value: { ...page, extensions: undefined } });
   for (const path of page.artboardPaths) boards.push({ path, pageId: page.id });
  }
 }
 const headers = topology.canvases.length + topology.pages.length, total = headers + boards.length;
 const paths = new Set(seenPaths);
 for (const board of boards) {
  if (paths.has(board.path)) throw new DesignError('duplicate_id', 'Descriptor path is used more than once', { path: board.path });
  paths.add(board.path);
 }
 const selected = boards.slice(Math.max(0, offset - headers), Math.max(0, offset + limit - headers));
 for (let start = 0; start < selected.length; start += 8) {
  for (const { path, value, pageId } of await Promise.all(selected.slice(start, start + 8).map(async board => ({ ...board, value: await readDescriptor(reader, board.path, artboardSchema) })))) {
   unique(value.id, path);
   if (value.pageId !== pageId) throw new DesignError('missing_reference', 'Artboard pageId does not match its parent', { path });
   topology.artboards.push({ path, value: { ...value, extensions: undefined } });
  }
 }
 const canvasCount = topology.canvases.length;
 topology.canvases = topology.canvases.slice(offset, offset + limit);
 topology.pages = topology.pages.slice(Math.max(0, offset - canvasCount), Math.max(0, offset + limit - canvasCount));
 return { manifest, topology, total };
}
