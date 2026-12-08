import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { artboardTopologyPatchSchema } from '../../contracts/artboard-topology.js';
import { DesignError, idSchema, revisionSchema } from '../../contracts/common.js';
import { artboardSchema } from '../../contracts/project.js';
import { trashEntrySchema, trashListEntrySchema, type TrashEntry, type TrashListEntry } from '../../contracts/trash.js';
import { workflowVersionSchema } from '../../contracts/workflow.js';
import { appendProjectEvent } from './events.js';
import type { EntityDescriptor, EntityIdentity, WorkflowScope } from './records.js';
import { checkRevision, operationReceipt, recordReceipt, type MutationContext } from './receipts.js';
import { readVersions } from './state.js';

const columns = `t.id AS trashId, t.entity_kind AS entityKind, t.entity_id AS entityId, t.parent_id AS parentId, t.parent_index AS parentIndex,
  t.before_revision AS beforeRevision, t.preserved_descriptor_hash AS preservedDescriptorHash, t.cascade_id AS cascadeId,
  t.deleted_event AS deletedEventId, t.restored_event AS restoredEventId, t.version`;
const open = 't.project_key = ? AND t.wc_id = ? AND t.restored_event IS NULL';

export function openTrash(db: DatabaseSync, scope: WorkflowScope): TrashEntry[] {
  return db.prepare(`SELECT ${columns} FROM trash_entries t WHERE ${open} ORDER BY t.rowid DESC`)
    .all(scope.projectKey, scope.workingCopyId).map(row => trashEntrySchema.parse(row));
}

export function describeOpenTrash(db: DatabaseSync, scope: WorkflowScope): TrashListEntry[] {
  const rows = db.prepare(`SELECT ${columns}, json_extract(t.descriptor_json, '$.descriptor.name') AS displayName,
    json_extract(p.descriptor_json, '$.descriptor.name') AS parentName, p.id IS NOT NULL AS parentInTrash
    FROM trash_entries t LEFT JOIN trash_entries p ON p.project_key = t.project_key AND p.wc_id = t.wc_id
      AND p.entity_id = t.parent_id AND p.restored_event IS NULL
    WHERE ${open} ORDER BY t.rowid DESC`).all(scope.projectKey, scope.workingCopyId);
  return rows.map(row => trashListEntrySchema.parse({
    ...row, displayName: row.displayName ?? undefined, parentName: row.parentName ?? undefined, parentInTrash: row.parentInTrash === 1,
  }));
}

export const trashMutationSchema = z.strictObject({
  contentRevision: revisionSchema, visibilityVersion: workflowVersionSchema, entries: z.array(trashEntrySchema),
  artboardPatch: artboardTopologyPatchSchema.optional(),
});

export interface TrashMutationInput {
  expectedRevision: string;
  expectedVisibilityVersion?: number;
  descriptors: EntityDescriptor[];
  resultRevision?: string;
}

function compareVersions(db: DatabaseSync, ctx: MutationContext, input: TrashMutationInput) {
  checkRevision(input.expectedRevision, ctx.contentRevision);
  const { visibilityVersion } = readVersions(db, ctx);
  if (input.expectedVisibilityVersion !== undefined && input.expectedVisibilityVersion !== visibilityVersion) {
    throw new DesignError('visibility_conflict', 'Project visibility changed.', { currentVisibilityVersion: visibilityVersion });
  }
  return visibilityVersion;
}

function advanceVisibility(db: DatabaseSync, ctx: MutationContext) {
  return Number(db.prepare('UPDATE projects SET visibility_version = visibility_version + 1 WHERE project_key = ? RETURNING visibility_version')
    .get(ctx.projectKey)?.visibility_version);
}

function descendants<T extends { entityId: string; parentId: string | null }>(parent: T, children: ReadonlyMap<string, T[]>): T[] {
  const result = [parent];
  for (const row of result) result.push(...children.get(row.entityId) ?? []);
  return result;
}

function byParent<T extends { parentId: string | null }>(entries: T[]) {
  const children = new Map<string, T[]>();
  for (const row of entries) {
    if (!row.parentId) continue;
    const siblings = children.get(row.parentId) ?? [];
    siblings.push(row);
    children.set(row.parentId, siblings);
  }
  return children;
}

export function deleteEntities(db: DatabaseSync, ctx: MutationContext, input: TrashMutationInput & {
  targets: EntityIdentity[]; legacyArtboard?: boolean; sourceAlreadyApplied?: true; compatibleFingerprint?: string;
}) {
  const prior = operationReceipt(db, ctx, trashMutationSchema, { compatibleFingerprint: input.compatibleFingerprint });
  if (prior) return { ...prior, changed: false };
  compareVersions(db, ctx, input);
  const hidden = new Set(openTrash(db, ctx).map(row => row.entityId));
  const visible = input.descriptors.filter(row => !hidden.has(row.entityId));
  const byId = new Map(input.descriptors.map(row => [row.entityId, row]));
  const children = byParent(visible);
  const targets = new Map(input.targets.map(row => [row.entityId, row.entityKind]));
  const groups = [...targets].flatMap(([id, kind]) => {
    const root = byId.get(id);
    if (!root || root.entityKind !== kind) throw new DesignError('missing_reference', 'Deletion target is unavailable.');
    if (root.parentId && (targets.has(root.parentId) || targets.has(byId.get(root.parentId)?.parentId ?? ''))) return [];
    if (hidden.has(id)) throw new DesignError('missing_reference', 'Deletion target is unavailable.');
    return [descendants(root, children)];
  });
  const removed = new Set(groups.flat().map(entity => entity.entityId));
  const canvases = visible.filter(row => row.entityKind === 'canvas' && !removed.has(row.entityId));
  if (!input.sourceAlreadyApplied && (!canvases.length || canvases.some(row => !children.get(row.entityId)?.some(child => !removed.has(child.entityId))))) {
    throw new DesignError('visibility_conflict', 'A project needs a visible canvas and each visible canvas needs a page.');
  }

  const entries = [];
  for (const group of groups) {
    const cascadeId = randomUUID();
    for (const row of group) {
      const { entityId, entityKind, parentId, parentIndex, preservedDescriptorHash } = row;
      const trashId = randomUUID();
      const deletedEventId = appendProjectEvent(db, ctx, ctx.actor, ctx.now, { entityKind, entityId, action: 'entity_deleted',
        contentRevision: input.resultRevision ?? ctx.contentRevision, operationId: ctx.operationId, correlationId: cascadeId, from: { parentId, parentIndex } });
      db.prepare(`INSERT INTO trash_entries(id,project_key,wc_id,entity_kind,entity_id,parent_id,parent_index,before_revision,
        preserved_descriptor_hash,descriptor_json,cascade_id,deleted_event) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(trashId, ctx.projectKey, ctx.workingCopyId, entityKind, entityId, parentId, parentIndex, ctx.contentRevision,
          preservedDescriptorHash, JSON.stringify(row), cascadeId, deletedEventId);
      entries.push({ trashId, entityKind, entityId, parentId, parentIndex, beforeRevision: ctx.contentRevision, preservedDescriptorHash,
        cascadeId, deletedEventId, restoredEventId: null, version: 1 });
    }
  }
  const root = groups[0]?.[0];
  const artboardPatch = input.legacyArtboard && root?.parentId
    ? { artboardId: root.entityId, pageId: root.parentId, path: root.path, index: visibleIndex(root, visible), artboard: null } : undefined;
  const result = { contentRevision: input.resultRevision ?? ctx.contentRevision, visibilityVersion: advanceVisibility(db, ctx), entries, artboardPatch };
  return { ...recordReceipt(db, ctx, result), changed: true };
}

export const trashLookupSchema = z.union([z.strictObject({ trashId: idSchema }),
  z.strictObject({ deletionOperationId: idSchema }), z.strictObject({ groupDeletionOperationId: idSchema })]);
export type TrashLookup = z.infer<typeof trashLookupSchema>;

export function findDeletedRoots(db: DatabaseSync, ctx: WorkflowScope, lookup: TrashLookup): TrashEntry[] {
  const rows = 'trashId' in lookup
    ? db.prepare(`SELECT ${columns} FROM trash_entries t WHERE t.project_key = ? AND t.wc_id = ? AND t.id = ?`)
      .all(ctx.projectKey, ctx.workingCopyId, lookup.trashId)
    : db.prepare(`SELECT ${columns} FROM trash_entries t JOIN project_events e ON e.event_id = t.deleted_event
      WHERE t.project_key = ? AND t.wc_id = ? AND t.entity_kind = 'artboard' AND e.operation_id = ?
      AND NOT EXISTS (SELECT 1 FROM trash_entries p WHERE p.project_key = t.project_key AND p.wc_id = t.wc_id
        AND p.cascade_id = t.cascade_id AND p.entity_id = t.parent_id)`)
      .all(ctx.projectKey, ctx.workingCopyId, 'deletionOperationId' in lookup ? lookup.deletionOperationId : lookup.groupDeletionOperationId);
  if ('groupDeletionOperationId' in lookup ? rows.length < 2 : rows.length !== 1) {
    throw new DesignError('missing_reference', 'Trash item is unavailable.');
  }
  return rows.map(row => trashEntrySchema.parse(row));
}

export function findDeleted(db: DatabaseSync, ctx: WorkflowScope, lookup: Exclude<TrashLookup, { groupDeletionOperationId: string }>) {
  const [row] = findDeletedRoots(db, ctx, lookup);
  if (!row) throw new DesignError('missing_reference', 'Trash item is unavailable.');
  return row;
}

export function restoreEntities(db: DatabaseSync, ctx: MutationContext, input: TrashMutationInput & {
  lookup: TrashLookup;
  expectedVersion?: number;
}) {
  const prior = operationReceipt(db, ctx, trashMutationSchema);
  if (prior) return { ...prior, changed: false };
  const roots = findDeletedRoots(db, ctx, input.lookup);
  const visibilityVersion = compareVersions(db, ctx, input);
  if (roots.some(root => root.restoredEventId || input.expectedVersion !== undefined && root.version !== input.expectedVersion)) {
    throw new DesignError('visibility_conflict', 'Trash item has already changed.');
  }
  const all = openTrash(db, ctx);
  const byId = new Map(input.descriptors.map(row => [row.entityId, row]));
  const hidden = new Set(all.map(row => row.entityId));
  if (roots.some(root => root.parentId && hidden.has(root.parentId))) throw new DesignError('visibility_conflict', 'Restore the parent first.');
  const group = roots.flatMap(root => descendants(root, byParent(all.filter(row => row.cascadeId === root.cascadeId))));
  for (const row of group) {
    const before = byId.get(row.entityId);
    if (!before || before.entityKind !== row.entityKind || before.parentId !== row.parentId || before.preservedDescriptorHash !== row.preservedDescriptorHash) {
      throw new DesignError('visibility_conflict', 'The preserved source or parent no longer matches the trash item.');
    }
  }
  const entries = group.map(row => {
    const { entityId, entityKind, parentId, parentIndex } = row;
    const restoredEventId = appendProjectEvent(db, ctx, ctx.actor, ctx.now, { entityId, entityKind, action: 'entity_restored',
      contentRevision: input.resultRevision ?? ctx.contentRevision, operationId: ctx.operationId, correlationId: row.cascadeId, to: { parentId, parentIndex } });
    db.prepare('UPDATE trash_entries SET restored_event = ?, version = version + 1 WHERE id = ? AND version = ?')
      .run(restoredEventId, row.trashId, row.version);
    return { ...row, restoredEventId, version: row.version + 1 };
  });
  const root = roots[0];
  const descriptor = root && byId.get(root.entityId);
  const restored = new Set(group.map(row => row.entityId));
  const visible = input.descriptors.filter(row => !hidden.has(row.entityId) || restored.has(row.entityId));
  const artboardPatch = 'deletionOperationId' in input.lookup && root && descriptor?.parentId ? {
    artboardId: root.entityId, pageId: descriptor.parentId, path: descriptor.path, index: visibleIndex(descriptor, visible),
    artboard: artboardSchema.parse(descriptor.descriptor),
  } : undefined;
  advanceVisibility(db, ctx);
  return { ...recordReceipt(db, ctx, { contentRevision: input.resultRevision ?? ctx.contentRevision, visibilityVersion: visibilityVersion + 1, entries, artboardPatch }), changed: true };
}

function visibleIndex(entry: EntityDescriptor, visible: EntityDescriptor[]): number {
  return visible.filter(row => row.parentId === entry.parentId && row.parentIndex < entry.parentIndex).length;
}
