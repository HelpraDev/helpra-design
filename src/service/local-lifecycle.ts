import { DesignError } from '../contracts/common.js';
import type { OperationActor, OperationInput } from '../contracts/operations.js';
import type { ApplyChangesInput, ApplyChangesResult } from '../contracts/project.js';
import type { TrashEntry } from '../contracts/trash.js';
import { hashBytes, jsonText } from '../project/paths.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import { withLocalLifecycle, type LocalLifecycleIntent } from '../project/workflow/lifecycle-journal.js';
import { localActor, localContext, readExistingLocalWorkflow } from '../project/workflow/local-store.js';
import { operationReceipt } from '../project/workflow/receipts.js';
import type { EntityDescriptor } from '../project/workflow/records.js';
import { readVersions } from '../project/workflow/state.js';
import { descriptors } from '../project/workflow/topology.js';
import { findDeleted, findDeletedRoots, openTrash, trashMutationSchema } from '../project/workflow/trash.js';
import type { LocalWorkflow } from './local-workflow.js';

export class LocalLifecycle {
  constructor(private readonly workspace: ProjectWorkspace, private readonly workflow: LocalWorkflow) {}

  delete<T extends ApplyChangesResult>(input: { operationId: string }, operation: Extract<LocalLifecycleIntent, { operation: 'design_delete_artboard' | 'design_mutate_topology' | 'design_batch_topology' }>['operation'],
    actor: OperationActor, run: () => Promise<T>) {
    return withLocalLifecycle({ operation, ...this.identity(input, actor) }, run);
  }

  restoreLegacy<T extends ApplyChangesResult>(input: OperationInput<'design_restore_artboard'>, actor: OperationActor, run: () => Promise<T>) {
    return withLocalLifecycle({ operation: 'design_restore_artboard', deletionOperationId: input.deletionOperationId, ...this.identity(input, actor) }, run);
  }

  restoreArtboards(input: OperationInput<'design_restore_artboard'>, actor: OperationActor) {
    const { workingCopyId, operationId, expectedRevision, deletionOperationId } = input;
    const identity = this.identity(input, actor);
    const lookup = { groupDeletionOperationId: deletionOperationId };
    return withLocalLifecycle({ operation: 'design_restore_artboard_group', ...identity, ...lookup }, async () => {
      const root = await this.workflow.root(workingCopyId);
      return this.workspace.applyPreparedFiles(workingCopyId, operationId, identity.fingerprint, async current => {
        if (current.contentRevision !== expectedRevision) throw new DesignError('source_conflict', 'Source changed.');
        const items = await readExistingLocalWorkflow(root, (db, scope) => findDeletedRoots(db, scope, lookup));
        const originalRevision = items?.[0]?.beforeRevision;
        if (!items || !originalRevision || items.some(item => item.restoredEventId || item.beforeRevision !== originalRevision)) {
          throw new DesignError('visibility_conflict', 'The original artboard group changed in the trash.');
        }
        const before = await this.snapshot(workingCopyId, undefined);
        if (before.reader.record.contentRevision !== expectedRevision) throw new DesignError('source_conflict', 'Source changed.');
        const original = await this.snapshot(workingCopyId, originalRevision);
        const changes = await restoreChanges(items, items, before, original);
        return { workingCopyId, operationId, expectedRevision, changeScope: { kind: 'project' }, changes };
      });
    });
  }

  async restore(input: OperationInput<'design_restore_entity'>, actor: OperationActor) {
    const { workingCopyId, trashId, operationId, expectedRevision, expectedVersion, expectedVisibilityVersion } = input;
    const lookup = { trashId };
    const operation = 'design_restore_entity';
    const identity = this.identity(input, actor);
    const plan = await this.workflow.run(workingCopyId, false, (db, scope, source) => {
      const ctx = localContext(source, identity.actor, operation, operationId, identity.fingerprint);
      const prior = operationReceipt(db, ctx, trashMutationSchema);
      if (prior) return { prior };
      const root = findDeleted(db, scope, lookup);
      const open = openTrash(db, scope);
      if (root.version !== expectedVersion || root.restoredEventId || readVersions(db, scope).visibilityVersion !== expectedVisibilityVersion) {
        throw new DesignError('visibility_conflict', 'The selected local trash item changed.');
      }
      if (root.parentId && open.some(item => item.entityId === root.parentId)) throw new DesignError('visibility_conflict', 'Restore the parent first.');
      if (source.contentRevision !== expectedRevision) throw new DesignError('source_conflict', 'Source changed.');
      const group = descendantRows(root, open.filter(item => item.cascadeId === root.cascadeId));
      return { root, group, source };
    });
    if (plan.prior) return { contentRevision: plan.prior.contentRevision, visibilityVersion: plan.prior.visibilityVersion, restored: plan.prior.entries };
    const before = await this.snapshot(workingCopyId, expectedRevision);
    const source = await this.snapshot(workingCopyId, plan.root.beforeRevision);
    const changes = await restoreChanges([plan.root], plan.group, before, source);
    await withLocalLifecycle({ operation, trashId, expectedVersion, expectedVisibilityVersion, ...identity },
      () => this.workspace.applyFiles({ workingCopyId, operationId, expectedRevision, changeScope: { kind: 'project' }, changes }));
    const finished = await this.workflow.run(workingCopyId, false, (db, _, current) =>
      operationReceipt(db, localContext(current, identity.actor, operation, operationId, identity.fingerprint), trashMutationSchema));
    if (!finished) throw new DesignError('service_unavailable', 'The local restore receipt is unavailable.');
    return { contentRevision: finished.contentRevision, visibilityVersion: finished.visibilityVersion, restored: finished.entries };
  }

  private identity(input: { operationId: string }, actor: OperationActor) {
    return { operationId: input.operationId, actor: localActor(actor.kind, actor.channel), fingerprint: hashBytes(JSON.stringify(input)) };
  }

  private async snapshot(copy: string, revision: string | undefined) {
    const reader = await this.workspace.openCanonicalSnapshot(copy, revision, { requireSaved: revision !== undefined, readOnly: true });
    const snapshot = await readSnapshotTopology(reader);
    return { reader, snapshot, entities: descriptors(reader, snapshot) };
  }
}

function descendantRows(root: TrashEntry, candidates: TrashEntry[]): TrashEntry[] {
  const group = [root];
  for (const row of group) group.push(...candidates.filter(item => item.parentId === row.entityId));
  return group;
}

type LocalSnapshot = Awaited<ReturnType<LocalLifecycle['snapshot']>>;

async function restoreChanges(roots: TrashEntry[], group: TrashEntry[], before: LocalSnapshot, original: LocalSnapshot) {
  const ids = new Set(group.map(row => row.entityId));
  const preserved = original.entities.filter(row => ids.has(row.entityId));
  if (before.entities.some(row => ids.has(row.entityId)) || preserved.length !== group.length) {
    throw new DesignError('visibility_conflict', 'The original identity is already in use or missing from history.');
  }
  const groupPaths = new Set(preserved.map(row => row.path));
  const byParent = new Map<string | null, TrashEntry[]>();
  for (const root of roots) {
    const siblings = byParent.get(root.parentId) ?? [];
    siblings.push(root);
    byParent.set(root.parentId, siblings);
  }
  const changes: ApplyChangesInput['changes'] = [];
  for (const [id, rows] of byParent) {
    const parent = before.entities.find(row => row.entityId === id);
    if (id && !parent) throw new DesignError('visibility_conflict', 'Restore the parent first.');
    const path = parent?.path ?? 'design.manifest.json';
    const children = rows.map(root => {
      const saved = preserved.find(row => row.entityId === root.entityId);
      if (!saved || saved.parentId !== root.parentId || saved.preservedDescriptorHash !== root.preservedDescriptorHash) {
        throw new DesignError('visibility_conflict', 'The saved trash descriptor has changed.');
      }
      return { path: saved.path, index: root.parentIndex, kind: root.entityKind };
    });
    changes.push({ path, expectedHash: hashBytes(await before.reader.readBytes(path)), content: updatedParent(parent, children, before) });
  }
  for (const item of preserved) {
    const children = original.entities.filter(row => row.parentId === item.entityId);
    if (children.every(row => groupPaths.has(row.path))) {
      changes.push({ path: item.path, expectedHash: null, content: Buffer.from(await original.reader.readBytes(item.path)).toString('base64'), encoding: 'base64' });
    } else {
      // An independently deleted child must stay out of the restored list.
      const kept = children.filter(row => groupPaths.has(row.path)).map(row => row.path);
      const key = item.entityKind === 'canvas' ? 'pagePaths' : 'artboardPaths';
      changes.push({ path: item.path, expectedHash: null, content: jsonText({ ...item.descriptor, [key]: kept }) });
    }
  }
  for (const path of new Set(original.snapshot.topology.artboards.filter(row => ids.has(row.value.id))
    .flatMap(row => [row.value.entrypoint.path, row.value.scenario.fixturePath]))) {
    if (path && !before.reader.members.has(path)) changes.push({ path, expectedHash: null,
      content: Buffer.from(await original.reader.readBytes(path)).toString('base64'), encoding: 'base64' });
  }
  return changes;
}

function updatedParent(parent: EntityDescriptor | undefined, children: { path: string; index: number; kind: TrashEntry['entityKind'] }[], before: LocalSnapshot) {
  const kind = children[0]?.kind;
  const paths = kind === 'canvas' ? before.snapshot.manifest.canvases
    : kind === 'page' ? before.snapshot.topology.canvases.find(row => row.value.id === parent?.entityId)?.value.pagePaths
      : before.snapshot.topology.pages.find(row => row.value.id === parent?.entityId)?.value.artboardPaths;
  if (!paths) throw new DesignError('visibility_conflict', 'The selected parent changed.');
  const next = [...paths];
  for (const child of children.toSorted((a, b) => a.index - b.index)) next.splice(child.index, 0, child.path);
  const key = kind === 'canvas' ? 'canvases' : kind === 'page' ? 'pagePaths' : 'artboardPaths';
  return jsonText({ ...(parent?.descriptor ?? before.snapshot.manifest), [key]: next });
}
