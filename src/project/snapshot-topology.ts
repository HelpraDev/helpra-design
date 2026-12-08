import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { artboardSchema, canvasSchema, designLockSchema, manifestSchema, pageSchema, type ProjectTopology } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotReader, SnapshotTopology } from '../contracts/project-read.types.js';
import { createConcurrencyLimiter, type ConcurrencyLimiter } from '../shared/concurrency.js';
import { parseDescriptor } from './format.js';

const SNAPSHOT_READ_CONCURRENCY = 8;

type ReadOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };
type DescriptorReader = Pick<SnapshotReader, 'readDescriptor'> & {
  readFile(file: string): Promise<{ content: string }>;
};

const schemaTags = new WeakMap<object, string>();
let nextSchemaTag = 0;
function tagForSchema(schema: object): string {
  let tag = schemaTags.get(schema);
  if (!tag) {
    tag = `s${++nextSchemaTag}`;
    schemaTags.set(schema, tag);
  }
  return tag;
}

/** Topology needs saved descriptors, not a source usage index or unrelated source bytes. */
export async function readDescriptor<T>(
  reader: DescriptorReader,
  file: string,
  schema: z.ZodType<T>,
  budget?: ProjectReadBudget,
): Promise<T> {
  const validate = (value: unknown) => parseDescriptor(value, file, schema);
  if (!budget && reader.readDescriptor) {
    return reader.readDescriptor(file, tagForSchema(schema), (content) => {
      try {
        return validate(JSON.parse(content));
      } catch (error) {
        if (error instanceof SyntaxError) throw new DesignError('invalid_input', 'Saved descriptor is invalid JSON', { path: file });
        throw error;
      }
    });
  }
  const { content } = await reader.readFile(file);
  try {
    return budget ? budget.parseJson(content, validate) : validate(JSON.parse(content));
  } catch (error) {
    if (error instanceof SyntaxError) throw new DesignError('invalid_input', 'Saved descriptor is invalid JSON', { path: file });
    throw error;
  }
}

export function readSnapshotTopology(
  reader: DescriptorReader,
  budget?: ProjectReadBudget,
  sharedLimiter?: ConcurrencyLimiter,
): Promise<SnapshotTopology> {
  return readTopologyDescriptors(reader, { verifyLock: true, budget, sharedLimiter });
}

export async function readTopologyDescriptors(
  reader: DescriptorReader,
  { verifyLock, budget, sharedLimiter }: {
    verifyLock?: boolean;
    budget?: ProjectReadBudget | undefined;
    sharedLimiter?: ConcurrencyLimiter | undefined;
  } = {},
): Promise<SnapshotTopology> {
  const read = <T>(file: string, schema: z.ZodType<T>) => readDescriptor(reader, file, schema, budget);
  const limit = budget ? undefined : (sharedLimiter ?? createConcurrencyLimiter(SNAPSHOT_READ_CONCURRENCY));
  const readTop = <T>(file: string, schema: z.ZodType<T>) =>
    limit ? limit(() => read(file, schema)) : read(file, schema);
  const manifest = await readTop('design.manifest.json', manifestSchema);
  if (verifyLock) await readTop('design.lock.json', designLockSchema);
  const topology: ProjectTopology = { canvases: [], pages: [], artboards: [] };
  const seenIds = new Set([manifest.projectId]);
  const seenPaths = new Set<string>();
  const unique = (id: string, file: string): void => {
    if (seenIds.has(id) || seenPaths.has(file)) throw new DesignError('duplicate_id', 'Descriptor ID or path is used more than once', { path: file, targetId: id });
    seenIds.add(id); seenPaths.add(file);
  };

  if (budget) {
    // Budgeted reads stay strictly sequential and depth-first so error priority and budget
    // accounting match the canonical traversal order.
    for (const canvasPath of manifest.canvases) {
      const canvas = await read(canvasPath, canvasSchema);
      unique(canvas.id, canvasPath);
      topology.canvases.push({ path: canvasPath, value: canvas });
      for (const pagePath of canvas.pagePaths) {
        const page = await read(pagePath, pageSchema);
        unique(page.id, pagePath);
        if (page.canvasId !== canvas.id) throw new DesignError('missing_reference', 'Page canvasId does not match its parent', { path: pagePath });
        topology.pages.push({ path: pagePath, value: page });
        for (const artboardPath of page.artboardPaths) {
          const artboard = await read(artboardPath, artboardSchema);
          unique(artboard.id, artboardPath);
          if (artboard.pageId !== page.id) throw new DesignError('missing_reference', 'Artboard pageId does not match its parent', { path: artboardPath });
          topology.artboards.push({ path: artboardPath, value: artboard });
        }
      }
    }
    return { manifest, topology };
  }

  // Unbudgeted reads share a single bounded leaf-read limiter while consuming prefetched
  // descriptors and failures strictly in depth-first traversal order.
  const leafLimit = limit ?? createConcurrencyLimiter(SNAPSHOT_READ_CONCURRENCY);
  let aborted = false;
  const schedule = <T>(file: string, schema: z.ZodType<T>): Promise<ReadOutcome<T>> =>
    leafLimit(async (): Promise<ReadOutcome<T>> => {
      if (aborted) return { ok: false, error: undefined };
      try {
        return { ok: true, value: await read(file, schema) };
      } catch (error) {
        return { ok: false, error };
      }
    });

  const canvasReads = manifest.canvases.map((file) => ({ file, pending: schedule(file, canvasSchema) }));
  try {
    for (const canvasItem of canvasReads) {
      const canvasOutcome = await canvasItem.pending;
      if (!canvasOutcome.ok) throw canvasOutcome.error;
      const canvas = canvasOutcome.value;
      unique(canvas.id, canvasItem.file);
      topology.canvases.push({ path: canvasItem.file, value: canvas });

      const pageReads = canvas.pagePaths.map((file) => ({ file, pending: schedule(file, pageSchema) }));
      for (const pageItem of pageReads) {
        const pageOutcome = await pageItem.pending;
        if (!pageOutcome.ok) throw pageOutcome.error;
        const page = pageOutcome.value;
        unique(page.id, pageItem.file);
        if (page.canvasId !== canvas.id) throw new DesignError('missing_reference', 'Page canvasId does not match its parent', { path: pageItem.file });
        topology.pages.push({ path: pageItem.file, value: page });

        const boardReads = page.artboardPaths.map((file) => ({ file, pending: schedule(file, artboardSchema) }));
        for (const boardItem of boardReads) {
          const boardOutcome = await boardItem.pending;
          if (!boardOutcome.ok) throw boardOutcome.error;
          const artboard = boardOutcome.value;
          unique(artboard.id, boardItem.file);
          if (artboard.pageId !== page.id) throw new DesignError('missing_reference', 'Artboard pageId does not match its parent', { path: boardItem.file });
          topology.artboards.push({ path: boardItem.file, value: artboard });
        }
      }
    }
    return { manifest, topology };
  } catch (error) {
    aborted = true;
    throw error;
  }
}

/** Published navigation metadata: validate headers and only the requested saved rows.
 * Full topology and full export audits keep their original exhaustive path. */
export async function readSnapshotTopologyPage(reader: SnapshotReader, offset: number, limit: number, signal?: AbortSignal): Promise<SnapshotTopology & { total: number }> {
  signal?.throwIfAborted();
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
    signal?.throwIfAborted();
    const value = await readDescriptor(reader, file, canvasSchema);
    unique(value.id, file);
    topology.canvases.push({ path: file, value: { ...value, extensions: undefined } });
    for (const pagePath of value.pagePaths) {
      signal?.throwIfAborted();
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
  for (let start = 0; start < selected.length; start += SNAPSHOT_READ_CONCURRENCY) {
    signal?.throwIfAborted();
    for (const { path, value, pageId } of await Promise.all(selected.slice(start, start + SNAPSHOT_READ_CONCURRENCY).map(async board => ({ ...board, value: await readDescriptor(reader, board.path, artboardSchema) })))) {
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
