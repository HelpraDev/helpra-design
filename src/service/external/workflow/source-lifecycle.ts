import { isDeepStrictEqual } from 'node:util';
import { DesignError } from '../../../contracts/common.js';
import { operationSchemas } from '../../../contracts/operations.js';
import type { SnapshotReader, SnapshotTopology } from '../../../contracts/project-read.types.js';
import type { ApplyChangesInput } from '../../../contracts/project.js';
import { componentChangePath } from '../../../project/project-component-dirs.js';
import { hashBytes, isDesignSystemPath } from '../../../project/paths.js';
import { prepareFilePatch } from '../../../project/project-files.js';
import { screenRecipePath } from '../../../project/screen-definitions.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { EntityIdentity } from '../../../project/workflow/records.js';
import type { ExternalInput } from '../operation-target.js';
import { forbidden, unavailableTarget } from '../policy.js';
import { restoreDescriptorReferences, type DescriptorProjection } from './descriptor-projection.js';
import { splitLifecycle } from './operations.js';
import { partitionTopology, projectVisibleSnapshot } from './visibility.js';

export type DiffOperation = 'design_apply_changes' | 'design_patch_files' | 'design_restore_snapshot';

function candidateReader(reader: SnapshotReader, changes: ApplyChangesInput['changes']): Pick<SnapshotReader, 'readFile'> {
  const changeByPath = new Map(changes.map(change => [change.path, change]));
  if (changeByPath.size !== changes.length) throw new DesignError('invalid_input', 'Provide one write per source path.');
  for (const change of changes) {
    if (change.expectedHash !== (reader.members.get(change.path)?.hash ?? null)) {
      throw new DesignError('source_conflict', 'A source file changed.');
    }
  }
  return {
    readFile(path) {
      const change = changeByPath.get(path);
      if (!change) return reader.readFile(path);
      if (change.content === null) throw forbidden();
      const bytes = Buffer.from(change.content, change.encoding ?? 'utf8');
      return Promise.resolve({ path, content: bytes.toString('utf8'), hash: hashBytes(bytes) });
    },
  };
}

const allNodes = ({ topology }: SnapshotTopology) => [
  ...topology.canvases.map(node => ({ ...node, entityKind: 'canvas' as const })),
  ...topology.pages.map(node => ({ ...node, entityKind: 'page' as const })),
  ...topology.artboards.map(node => ({ ...node, entityKind: 'artboard' as const })),
];

function removedTargets(before: SnapshotTopology, next: SnapshotTopology, changes: ApplyChangesInput['changes'],
  hidden: ReadonlySet<string>): EntityIdentity[] {
  const original = allNodes(before);
  const candidate = allNodes(next);
  const nextById = new Map(candidate.map(node => [node.value.id, node]));
  const filtered = original.filter(node => !nextById.has(node.value.id));
  const deletedPaths = new Set(filtered.map(node => node.path));
  if (original.some(node => hidden.has(node.value.id) && nextById.has(node.value.id) &&
      !isDeepStrictEqual(node, nextById.get(node.value.id)))) throw unavailableTarget();
  if (!filtered.length) {
    if (changes.some(change => change.content === null)) throw forbidden();
    return [];
  }
  const allowed = new Set(deletedPaths);
  const rootsOf = (nodes: ReturnType<typeof allNodes>) => nodes.flatMap(node => 'entrypoint' in node.value
    ? [node.value.entrypoint.path, node.value.scenario.fixturePath, screenRecipePath(node.value.entrypoint.path)] : []);
  const retainedRoots = new Set(rootsOf(candidate));
  const removedRoots = new Set(rootsOf(filtered).filter(path => path && !retainedRoots.has(path)));
  const refs = (paths: string[]) => paths.filter(path => !deletedPaths.has(path));
  const manifest = { ...before.manifest, canvases: refs(before.manifest.canvases) };
  if (!isDeepStrictEqual(manifest, next.manifest) || candidate.length !== original.length - filtered.length) throw splitLifecycle();
  if (manifest.canvases.length !== before.manifest.canvases.length) allowed.add('design.manifest.json');
  for (const node of original) {
    if (deletedPaths.has(node.path)) continue;
    const value = node.entityKind === 'canvas' && 'pagePaths' in node.value ? { ...node.value, pagePaths: refs(node.value.pagePaths) }
      : node.entityKind === 'page' && 'artboardPaths' in node.value ? { ...node.value, artboardPaths: refs(node.value.artboardPaths) }
        : node.value;
    if (!isDeepStrictEqual(node.value, value)) allowed.add(node.path);
    if (!isDeepStrictEqual({ ...node, value }, nextById.get(node.value.id))) throw splitLifecycle();
  }
  if (changes.some(change => (!allowed.has(change.path) && !(removedRoots.has(change.path) && change.content === null)) ||
      deletedPaths.has(change.path) && change.content !== null)) throw splitLifecycle();
  return filtered.map(node => ({ entityKind: node.entityKind, entityId: node.value.id }));
}

function patchProjectedFiles(reader: SnapshotReader, manifest: SnapshotTopology['manifest'], projections: Map<string, DescriptorProjection>,
  request: Parameters<typeof prepareFilePatch>[1]) {
  if (!projections.size) return prepareFilePatch(reader, request);
  const expectedHashes = new Map(request.patches.map(patch => [componentChangePath(manifest, patch.path), patch.expectedHash]));
  return prepareFilePatch({
    readFile(path) {
      const view = projections.get(path);
      return view && expectedHashes.get(path) === view.hash
        ? Promise.resolve({ path, content: view.bytes.toString('utf8'), hash: view.hash })
        : reader.readFile(path);
    },
  }, request);
}

export async function planSourceLifecycle(workspace: ProjectWorkspace, action: DiffOperation, raw: ExternalInput, hidden: ReadonlySet<string>) {
  const request = operationSchemas[action].parse(raw);
  const { workingCopyId, expectedRevision } = request;
  const current = await workspace.openCanonicalSnapshot(workingCopyId, undefined, { readOnly: true });
  const reader = current.record.contentRevision === expectedRevision ? current
    : await workspace.openCanonicalSnapshot(workingCopyId, expectedRevision, { requireSaved: true }).catch((error: unknown) => {
      if (error instanceof DesignError && error.code === 'snapshot_unavailable') throw new DesignError('source_conflict', 'Source changed.');
      throw error;
    });
  const before = await readSnapshotTopology(reader);
  if ('snapshotRevision' in request) {
    const saved = await workspace.openCanonicalSnapshot(workingCopyId, request.snapshotRevision, { requireSaved: true });
    const next = await readSnapshotTopology(saved);
    const changes = await restoreChanges(reader, saved, Boolean(before.manifest.designSystemRef));
    return { request, apply: { changes, changeScope: { kind: 'project' as const } }, targets: removedTargets(before, next, changes, hidden) };
  }
  const projection = hidden.size ? partitionTopology(before, hidden).changed : new Map<string, DescriptorProjection>();
  const apply = 'patches' in request ? await patchProjectedFiles(reader, before.manifest, projection, request) : request;
  const changes = apply.changes.map(change => {
    const path = componentChangePath(before.manifest, change.path);
    const view = projection.get(path);
    if (!view || change.expectedHash !== view.hash || change.content === null) return { ...change, path };
    const content = Buffer.from(change.content, change.encoding ?? 'utf8').toString('utf8');
    return { path, content: restoreDescriptorReferences(view, content), expectedHash: reader.members.get(path)?.hash ?? null };
  });
  const next = await readSnapshotTopology(candidateReader(reader, changes));
  return { request, apply: { ...apply, changes }, targets: removedTargets(before, next, changes, hidden) };
}

async function restoreChanges(before: SnapshotReader, after: SnapshotReader, shared: boolean): Promise<ApplyChangesInput['changes']> {
  const paths = new Set([...before.record.files, ...after.record.files].map(file => file.path));
  const changes: ApplyChangesInput['changes'] = [];
  for (const path of paths) {
    if (shared && isDesignSystemPath(path)) continue;
    const original = before.members.get(path);
    const replacement = after.members.get(path);
    if (original?.hash === replacement?.hash) continue;
    const content = replacement ? Buffer.from(await after.readBytes(path)).toString('base64') : null;
    changes.push({ path, content, expectedHash: original?.hash ?? null, encoding: 'base64' });
  }
  return changes;
}

export async function assertCanonicalVisibility(before: SnapshotReader, after: SnapshotReader, hidden: ReadonlySet<string>,
  changed?: ReadonlySet<string>) {
  const [original, next] = await Promise.all([readSnapshotTopology(before), readSnapshotTopology(after)]);
  const nextById = new Map(allNodes(next).map(node => [node.value.id, node]));
  for (const entry of allNodes(original)) {
    const candidate = nextById.get(entry.value.id);
    if (!candidate || candidate.entityKind !== entry.entityKind) throw splitLifecycle();
    if (hidden.has(entry.value.id) && (candidate.path !== entry.path ||
        (changed?.has(entry.path) ?? after.members.get(candidate.path)?.hash !== before.members.get(entry.path)?.hash))) throw unavailableTarget();
  }
  if (hidden.size) {
    const hiddenEntities = allNodes(original).filter(entry => hidden.has(entry.value.id))
      .map(entry => ({ entityId: entry.value.id, entityKind: entry.entityKind }));
    const visible = await projectVisibleSnapshot(before, hiddenEntities, 1);
    for (const file of before.record.files) {
      if (file.path === 'design.graph.json' || visible.members.has(file.path)) continue;
      if (changed?.has(file.path) ?? after.members.get(file.path)?.hash !== file.hash) throw unavailableTarget();
    }
  }
}
