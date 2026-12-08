import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import {
  artboardSchema, canvasSchema, manifestSchema, pageSchema,
  batchTopologyInputSchema,
  type ApplyChangesInput, type ApplyChangesResult, type Artboard, type Canvas, type Manifest, type Page,
  type TopologyInput, type WorkspaceService,
} from '../contracts/project.js';
import { descriptorText, parseDescriptor } from './format.js';
import { sourceReceiptContext } from './source-receipt-context.js';
import { hashBytes } from './paths.js';
import { createAuthoredScreen, editAuthoredScreen } from './screen-authoring.js';
import { usesScreenPool } from './screen-pool.js';
import { readDescriptor, readSnapshotTopology } from './snapshot-topology.js';
import { systemSchema } from '../contracts/system.js';
import { defaultSystemTheme } from '../system/theme-layers.js';
import { artboardPlacementSchema } from '../contracts/artboard-appearance.js';
import { cloneContentSchema } from '../contracts/artboard-topology.js';
import { emptyArtboardSource, forkArtboardSource } from './artboard-source.js';
import { placeArtboard } from './artboard-placement.js';
import { firstPageName } from './initial-canvas.js';

type Entity = TopologyInput['entity'];
type Node = { entity: 'canvas'; path: string; value: Canvas }
  | { entity: 'page'; path: string; value: Page }
  | { entity: 'artboard'; path: string; value: Artboard };
type Document = Manifest | Canvas | Page | Artboard;
const valueSchemas = {
  canvas: canvasSchema.pick({ name: true, order: true, extensions: true }).partial(),
  page: pageSchema.pick({ name: true, order: true, route: true, extensions: true }).partial(),
  artboard: artboardSchema.pick({ name: true, order: true, position: true, viewport: true, theme: true, borderRadius: true, background: true, entrypoint: true, scenario: true, extensions: true }).partial(),
};
const renameSchema = z.strictObject({ name: z.string().min(1) });
const moveSchema = z.strictObject({ order: z.number().int().optional() });
const boardMoveSchema = artboardSchema.pick({ order: true, position: true, viewport: true, theme: true, borderRadius: true, scenario: true }).partial();
const boardCreateSchema = valueSchemas.artboard.extend({
  emptySketch: z.boolean().optional(), placement: artboardPlacementSchema.optional(),
});
const boardDuplicateSchema = valueSchemas.artboard.extend({
  cloneContent: cloneContentSchema.optional(), placement: artboardPlacementSchema.optional(),
  targetCanvasId: z.string().optional(), copyTransitions: z.boolean().optional(),
});
const composeSchema = z.strictObject({ composition: z.unknown() });

export type TopologyBeforeCommit = (deletedArtboardIds: readonly string[]) => Promise<void>;

export type BatchTopologyInput = z.infer<typeof batchTopologyInputSchema>;
export interface TopologyResult extends ApplyChangesResult { steps: { id: string; entity: Entity }[][] }

export async function mutateTopology(
  workspace: WorkspaceService & { applyFiles(input: ApplyChangesInput, afterGuard?: () => Promise<void>): Promise<ApplyChangesResult> },
  { workingCopyId, operationId, expectedRevision, ...step }: TopologyInput,
  beforeCommit?: TopologyBeforeCommit,
): Promise<TopologyResult> {
  return mutateTopologyBatch(workspace, { workingCopyId, operationId, expectedRevision, steps: [step] }, beforeCommit);
}

export async function mutateTopologyBatch(
  workspace: WorkspaceService & { applyFiles(input: ApplyChangesInput, afterGuard?: () => Promise<void>): Promise<ApplyChangesResult> },
  batch: BatchTopologyInput,
  beforeCommit?: TopologyBeforeCommit,
): Promise<TopologyResult> {
  const { workingCopyId, operationId, expectedRevision } = batch;
  const receiptContext = sourceReceiptContext();
  const omitInitialApproval = receiptContext && !receiptContext.legacyPayload;
  const reader = await (async () => {
    try { return await workspace.openSnapshot(workingCopyId, expectedRevision); }
    catch (error) {
      if (error instanceof DesignError && error.code === 'snapshot_unavailable') {
        const current = await workspace.revision(workingCopyId);
        if (current.contentRevision !== expectedRevision) throw new DesignError('source_conflict', 'Source changed before the topology operation', { currentRevision: current.contentRevision, diff: [] });
      }
      throw error;
    }
  })();
  const { manifest, topology } = await readSnapshotTopology(reader);
  const system = reader.members.has(manifest.designSystem)
    && batch.steps.some(input => input.kind === 'create' && input.entity === 'artboard')
    ? await readDescriptor(reader, manifest.designSystem, systemSchema) : undefined;
  const defaultTheme = defaultSystemTheme(system);
  const authoring = { manifest, reader };
  const nodes = new Map<string, Node>();
  for (const entry of topology.canvases) nodes.set(entry.value.id, { entity: 'canvas', ...entry });
  for (const entry of topology.pages) nodes.set(entry.value.id, { entity: 'page', ...entry });
  for (const entry of topology.artboards) nodes.set(entry.value.id, { entity: 'artboard', ...entry });
  const originalPaths = new Set(['design.manifest.json', ...Array.from(nodes.values(), (node) => node.path)]);
  const changes = new Map<string, Document | null>();
  const sourceChanges = new Map<string, ApplyChangesInput['changes'][number]>();
  const addSource = (updates: ApplyChangesInput['changes']): void => {
    for (const update of updates) sourceChanges.set(update.path, {
      ...update, expectedHash: sourceChanges.get(update.path)?.expectedHash ?? update.expectedHash,
    });
  };
  const overlayReader = {
    ...reader,
    members: {
      get: (file: string) => {
        const change = sourceChanges.get(file);
        return change?.content != null
          ? { path: file, hash: hashBytes(change.content), size: Buffer.byteLength(change.content) }
          : reader.members.get(file);
      },
      has: (file: string) => sourceChanges.has(file) || reader.members.has(file),
    },
    readFile: async (file: string) => {
      const content = sourceChanges.get(file)?.content;
      return content == null ? reader.readFile(file) : { path: file, content, hash: hashBytes(content) };
    },
    readBytes: async (file: string) => {
      const content = sourceChanges.get(file)?.content;
      return content == null ? reader.readBytes(file) : Buffer.from(content);
    },
  };
  const deletedArtboardIds: string[] = [];
  const steps: TopologyResult['steps'] = [];
  let ordinal = 0;
  const siblings = (parent: Node | undefined) => [...nodes.values()].flatMap(node =>
    node.entity === 'artboard' && node.value.pageId === parent?.value.id ? [node.value] : []);
  const updateReferences = (entity: Entity, parent: Node | undefined, filenames: string[]) => {
    const refs = references(entity, parent);
    refs.splice(0, refs.length, ...filenames);
    if (parent) touch(parent); else changes.set('design.manifest.json', manifest);
  };
  const touch = (node: Node): void => { changes.set(node.path, node.value); };
  const find = (id: string | undefined, entity: Entity): Node => {
    if (!id) throw new DesignError('invalid_input', `${entity} ID is required`);
    const node = nodes.get(id);
    if (!node || node.entity !== entity) throw new DesignError('missing_reference', `Unknown ${entity} target`, { targetId: id });
    return node;
  };
  const parentId = (node: Node): string | undefined => node.entity === 'canvas' ? undefined : node.entity === 'page' ? node.value.canvasId : node.value.pageId;
  const parentFor = (entity: Entity, id: string | undefined): Node | undefined => {
    if (entity === 'canvas') {
      if (id !== undefined) throw new DesignError('invalid_input', 'Canvases belong to the project, not another entity');
      return undefined;
    }
    return find(id, entity === 'page' ? 'canvas' : 'page');
  };
  const references = (entity: Entity, parent: Node | undefined): string[] => {
    if (entity === 'canvas') return manifest.canvases;
    if (entity === 'page' && parent?.entity === 'canvas') return parent.value.pagePaths;
    if (entity === 'artboard' && parent?.entity === 'page') return parent.value.artboardPaths;
    throw new DesignError('missing_reference', `A valid parent is required for ${entity}`);
  };
  const updateReference = (node: Node, parent: Node | undefined, attach: boolean): void => {
    const refs = references(node.entity, parent);
    if (attach) refs.push(node.path);
    else refs.splice(0, refs.length, ...refs.filter((filename) => filename !== node.path));
    if (parent) touch(parent); else changes.set('design.manifest.json', manifest);
  };
  const nextOrder = (entity: Entity, parent: Node | undefined): number => {
    const refs = new Set(references(entity, parent));
    return Math.max(-1, ...Array.from(nodes.values()).filter((node) => refs.has(node.path)).map((node) => node.value.order)) + 1;
  };
  const newId = (entity: Entity, sourceId = 'created'): string => {
    const id = `${entity}-${hashBytes(JSON.stringify([workingCopyId, operationId, entity, sourceId, ...(ordinal ? [ordinal] : [])])).slice(7, 39)}`;
    return id;
  };
  const add = (entity: Entity, parent: Node | undefined, value: unknown, id: string): Node => {
    const directory = parent ? `${path.posix.dirname(parent.path)}/${entity === 'page' ? 'pages' : 'artboards'}` : 'canvases';
    const filename = `${directory}/${id}/${entity}.json`;
    if (nodes.has(id) || id === manifest.projectId || reader.members.has(filename) && !originalPaths.has(filename)) {
      throw new DesignError('duplicate_id', 'Topology ID or descriptor already exists', { targetId: id });
    }
    let node: Node;
    if (entity === 'canvas') node = { entity, path: filename, value: parseDescriptor(value, filename, canvasSchema) };
    else if (entity === 'page') node = { entity, path: filename, value: parseDescriptor(value, filename, pageSchema) };
    else node = { entity, path: filename, value: parseDescriptor(value, filename, artboardSchema) };
    nodes.set(id, node); touch(node); updateReference(node, parent, true);
    return node;
  };
  const byPath = (filename: string): Node => {
    const node = Array.from(nodes.values()).find((entry) => entry.path === filename);
    if (!node) throw new DesignError('missing_reference', 'Missing nested topology descriptor', { path: filename });
    return node;
  };
  const children = (node: Node): Node[] => (node.entity === 'canvas' ? node.value.pagePaths : node.entity === 'page' ? node.value.artboardPaths : []).map(byPath);
  const duplicate = async (source: Node, parent: Node | undefined, patch: z.infer<typeof boardDuplicateSchema> | object): Promise<Node> => {
    const descendants = children(source);
    const id = newId(source.entity, source.value.id);
    let value: object;
    if (source.entity === 'artboard') {
      const { cloneContent, placement, targetCanvasId, copyTransitions, ...metadata } = boardDuplicateSchema.parse(patch);
      if (targetCanvasId && (parent?.entity !== 'page' || parent.value.canvasId !== targetCanvasId)) {
        throw new DesignError('invalid_input', 'Target page does not belong to the target canvas');
      }
      if (metadata.entrypoint) throw new DesignError('invalid_input', 'The server chooses the duplicate entrypoint');
      const fork = cloneContent === 'empty_shell' ? emptyArtboardSource(manifest, id)
        : await forkArtboardSource(manifest, overlayReader, source.value, id);
      addSource(fork.changes);
      const viewport = metadata.viewport ?? source.value.viewport;
      const available = siblings(parent);
      const targetPosition = placement ?? (metadata.position
        ? { mode: 'exact' as const, ...metadata.position, avoidOverlap: false }
        : { mode: 'relative' as const, position: 'right' as const, align: 'start' as const, avoidOverlap: true,
          relativeToArtboardId: source.value.pageId === parent?.value.id ? source.value.id : undefined });
      if (targetPosition.mode === 'relative' && !targetPosition.relativeToArtboardId && source.value.pageId === parent?.value.id) {
        targetPosition.relativeToArtboardId = source.value.id;
      }
      value = {
        ...source.value, ...metadata, id, pageId: parent?.value.id, viewport,
        entrypoint: fork.entrypoint, recipeSourceDirectory: 'recipeSourceDirectory' in fork ? fork.recipeSourceDirectory : undefined,
        position: placeArtboard(available, viewport, { ...targetPosition, avoidOverlap: placement ? true : targetPosition.avoidOverlap }),
        approval: omitInitialApproval ? undefined : { status: 'in_progress', updatedAt: reader.record.createdAt }, reference: undefined,
        transitions: copyTransitions && source.value.pageId === parent?.value.id ? source.value.transitions : undefined,
        ...(cloneContent === 'empty_shell' ? { scenario: metadata.scenario ?? { id: 'default' } } : {}),
      };
    } else if (source.entity === 'page') {
      value = { ...source.value, ...patch, id, canvasId: parent?.value.id, artboardPaths: [] };
    } else {
      value = { ...source.value, ...patch, id, pagePaths: [] };
    }
    const copy = add(source.entity, parent, value, id);
    for (const child of descendants) await duplicate(child, copy, child.entity === 'artboard' ? { position: child.value.position } : {});
    return copy;
  };

  const resolveRef = (id?: string) => {
    if (!id?.startsWith('$prev')) return id;
    const match = /^\$prev(?:\[(\d+)\])?\.id$/.exec(id);
    const target = match && steps.at(-1)?.[Number(match[1] ?? 0)];
    if (!target) throw new DesignError('missing_reference', 'Unknown previous topology result');
    return target.id;
  };
  const applyStep = async (input: Omit<TopologyInput, 'workingCopyId' | 'operationId' | 'expectedRevision'>): Promise<Node> => {
    if (input.kind === 'create') {
      if (input.id !== undefined && input.entity !== 'artboard') throw new DesignError('invalid_input', 'Explicit create IDs are available for artboards', { field: 'id', expected: 'omit for canvas or page' });
      const parent = parentFor(input.entity, input.parentId);
      const { composition, ...valuePatch } = input.value ?? {};
      if (composition !== undefined && input.entity !== 'artboard') {
        throw new DesignError('invalid_input', 'A screen composition can only create an artboard');
      }
      const { emptySketch, placement, ...metadata } = input.entity === 'artboard'
        ? parseDescriptor(valuePatch, 'topology value', boardCreateSchema)
        : { ...parseDescriptor(valuePatch, 'topology value', valueSchemas[input.entity]), emptySketch: undefined, placement: undefined };
      const patch = metadata;
      const id = input.id ?? newId(input.entity);
      let generatedEntrypoint: Artboard['entrypoint'] | undefined;
      if (input.entity === 'artboard' && emptySketch) {
        const authored = emptyArtboardSource(manifest, id);
        addSource(authored.changes);
        generatedEntrypoint = authored.entrypoint;
      } else if (input.entity === 'artboard' && (usesScreenPool(manifest, reader) || composition !== undefined)) {
        if ('entrypoint' in patch && patch.entrypoint !== undefined) {
          throw new DesignError('invalid_input', 'The server chooses the entrypoint for a screen composition');
        }
        const authored = await createAuthoredScreen(authoring, id, composition);
        addSource(authored.changes);
        generatedEntrypoint = authored.entrypoint;
      }
      const common = { schemaVersion: 1, id, name: `Untitled ${input.entity}`, order: nextOrder(input.entity, parent), ...patch };
      const value = input.entity === 'canvas' ? { ...common, pagePaths: [] }
        : input.entity === 'page' ? { ...common, canvasId: parent?.value.id, artboardPaths: [] }
          : { position: { x: 0, y: 0 }, viewport: { width: 1120, height: 800 }, scenario: { id: 'default' }, ...common, theme: 'theme' in patch ? patch.theme ?? defaultTheme : defaultTheme, ...(generatedEntrypoint && { entrypoint: generatedEntrypoint }), pageId: parent?.value.id };
      if (placement && input.entity === 'artboard' && 'viewport' in value) {
        const parsed = artboardSchema.parse(value);
        return add(input.entity, parent, { ...parsed, position: placeArtboard(siblings(parent), parsed.viewport, placement) }, id);
      }
      return add(input.entity, parent, value, id);
    } else {
      const target = find(input.id, input.entity);
      if (input.kind === 'compose') {
        if (target.entity !== 'artboard' || input.parentId !== undefined) {
          throw new DesignError('invalid_input', 'Compose edits an existing artboard in its current page');
        }
        const { composition } = parseDescriptor(input.value, 'topology value', composeSchema);
        const shared = [...nodes.values()].some(node => node.entity === 'artboard' && node !== target && node.value.entrypoint.path === target.value.entrypoint.path);
        const authored = await editAuthoredScreen({ manifest, reader: overlayReader }, target.value, composition, shared);
        if (authored.artboard !== target.value) {
          target.value = authored.artboard;
          touch(target);
        }
        addSource(authored.changes);
      } else if (input.kind === 'rename') {
        if (input.parentId !== undefined) throw new DesignError('invalid_input', 'Rename cannot change the parent');
        target.value.name = parseDescriptor(input.value, 'topology value', renameSchema).name;
        touch(target);
      } else if (input.kind === 'move' || input.kind === 'reorder') {
        const patch = parseDescriptor(input.value ?? {}, 'topology value', target.entity === 'artboard' ? boardMoveSchema : moveSchema);
        const previous = parentFor(target.entity, parentId(target));
        const parent = parentFor(target.entity, input.parentId ?? parentId(target));
        const sameParent = parent?.value.id === previous?.value.id;
        if (input.kind === 'reorder' && (!sameParent || patch.order === undefined)) {
          throw new DesignError('invalid_input', 'Reorder requires an order within the current parent');
        }
        if (sameParent && patch.order !== undefined && (input.kind === 'reorder' || target.entity === 'page')) {
          const previousOrder = references(target.entity, parent).map(byPath)
            .sort((a, b) => a.value.order - b.value.order).filter(node => node !== target);
          previousOrder.splice(Math.max(0, Math.min(patch.order, previousOrder.length)), 0, target);
          updateReferences(target.entity, parent, previousOrder.map(node => node.path));
          if (target.entity === 'artboard') Object.assign(target.value, patch);
          for (const [index, node] of previousOrder.entries()) {
            if (node.value.order === index && node !== target) continue;
            node.value.order = index;
            touch(node);
          }
        } else {
          if (patch.order !== undefined) target.value.order = patch.order;
          if (target.entity === 'artboard') {
            const metadata = parseDescriptor(input.value ?? {}, 'topology value', boardMoveSchema);
            Object.assign(target.value, metadata);
          }
          if (!sameParent) {
            updateReference(target, previous, false);
            if (target.entity === 'page') target.value.canvasId = parent?.value.id ?? '';
            if (target.entity === 'artboard') target.value.pageId = parent?.value.id ?? '';
            updateReference(target, parent, true);
          }
          touch(target);
        }
      } else if (input.kind === 'duplicate') {
        const patch = parseDescriptor(input.value ?? {}, 'topology value', target.entity === 'artboard' ? boardDuplicateSchema : valueSchemas[target.entity]);
        let destination = input.parentId ?? parentId(target);
        if (target.entity === 'artboard' && 'targetCanvasId' in patch && typeof patch.targetCanvasId === 'string' && !input.parentId) {
          const canvas = find(patch.targetCanvasId, 'canvas');
          if (canvas.entity === 'canvas' && parentFor('artboard', destination)?.value.id !== undefined) {
            const existing = find(destination, 'page');
            if (existing.entity === 'page' && existing.value.canvasId !== canvas.value.id) {
              const page = children(canvas).sort((a, b) => a.value.order - b.value.order)[0];
              if (!page) throw new DesignError('missing_reference', 'Target canvas has no page');
              destination = page.value.id;
            }
          }
        }
        const parent = parentFor(target.entity, destination);
        return duplicate(target, parent, { name: `${target.value.name} copy`, order: nextOrder(target.entity, parent), ...patch });
      } else {
        if (input.parentId !== undefined) throw new DesignError('invalid_input', 'Delete cannot change the parent');
        parseDescriptor(input.value ?? {}, 'topology value', z.strictObject({}));
        const parent = parentFor(target.entity, parentId(target));
        if (target.entity === 'canvas' && manifest.canvases.length <= 1) {
          throw new DesignError('invalid_input', 'Cannot delete the last canvas of a project');
        }
        if (target.entity === 'page' && parent?.entity === 'canvas' && parent.value.pagePaths.length <= 1) {
          throw new DesignError('invalid_input', 'Cannot delete the last page of a canvas');
        }
        updateReference(target, parent, false);
        const remove = (node: Node): void => {
          for (const child of children(node)) remove(child);
          if (node.entity === 'artboard' && target.entity !== 'artboard') deletedArtboardIds.push(node.value.id);
          changes.set(node.path, null);
          nodes.delete(node.value.id);
        };
        remove(target);
      }
      return target;
    }
  };

  const originalRoots = manifest.sourceRoots.length;
  for (const { themes, gap, ...step } of batch.steps) {
    if (themes && (step.entity !== 'artboard' || !['create', 'duplicate'].includes(step.kind) || step.kind === 'create' && step.id)) {
      throw new DesignError('invalid_input', 'Themes expand an artboard create with generated IDs or an artboard duplicate', { field: 'steps.themes', expected: 'create or duplicate artboard' });
    }
    if (gap !== undefined && !themes) throw new DesignError('invalid_input', 'Gap requires a theme group', { field: 'steps.gap', expected: 'provide themes' });
    const resolved = { ...step, id: resolveRef(step.id), parentId: resolveRef(step.parentId) };
    const result: TopologyResult['steps'][number] = [];
    let previous: Artboard | undefined;
    for (const theme of themes ?? [undefined]) {
      const value = theme ? { ...step.value, theme } : step.value;
      if (value && theme && previous) {
        delete value.placement;
        value.position = { x: previous.position.x + previous.viewport.width + (gap ?? 120), y: previous.position.y };
      }
      if (value && theme && step.kind === 'create') {
        if (!value.placement && !value.position) value.placement = { mode: 'relative' };
        if (!value.composition && !value.entrypoint) value.emptySketch ??= true;
      }
      const node = await applyStep({ ...resolved, value });
      if (node.entity === 'artboard') previous = node.value;
      result.push({ id: node.value.id, entity: node.entity });
      ordinal++;
    }
    steps.push(result);
  }
  for (const canvas of nodes.values()) {
    if (canvas.entity !== 'canvas' || canvas.value.pagePaths.length) continue;
    const id = newId('page', canvas.value.id);
    add('page', canvas, { schemaVersion: 1, id, canvasId: canvas.value.id, name: firstPageName, order: 0, artboardPaths: [] }, id);
  }
  if (manifest.sourceRoots.length !== originalRoots) changes.set('design.manifest.json', manifest);

  const pending = Array.from(changes, ([filename, document]) => {
    const original = originalPaths.has(filename) ? reader.members.get(filename) : undefined;
    const schema: z.ZodType<Document> = document && 'projectId' in document ? manifestSchema : document && 'pagePaths' in document ? canvasSchema : document && 'artboardPaths' in document ? pageSchema : artboardSchema;
    const content = document === null ? null : descriptorText(parseDescriptor(document, filename, schema));
    return { path: filename, expectedHash: original?.hash ?? null, content };
  }).filter(change => change.content !== null || change.expectedHash !== null);
  const step = batch.steps.length === 1 ? batch.steps[0] : undefined;
  const changeScope = step?.entity === 'artboard' && step.id && step.kind !== 'create' ? { kind: 'artboard' as const, artboardId: step.id } : { kind: 'project' as const };
  const result = await workspace.applyFiles(
    { workingCopyId, operationId, expectedRevision, changes: [...pending, ...sourceChanges.values()], changeScope },
    beforeCommit ? () => beforeCommit(deletedArtboardIds) : undefined,
  );
  return { ...result, steps };
}
