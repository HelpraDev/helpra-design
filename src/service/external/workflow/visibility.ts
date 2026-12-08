import { localComponentDirs } from '../../../contracts/project-component-dirs.js';
import { DesignError } from '../../../contracts/common.js';
import type { SnapshotReader, SnapshotReadOptions, SnapshotTopology } from '../../../contracts/project-read.types.js';
import { hashBytes } from '../../../project/paths.js';
import { screenRecipePath } from '../../../project/screen-definitions.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import { verifiedSourceWindow } from '../../../project/source-window.js';
import type { EntityIdentity } from '../../../project/workflow/records.js';
import { collectRenderClosure } from '../../../render/inputs.js';
import { renderClosureIncludes } from '../../../render/closure-membership.js';
import { projectDescriptor, type DescriptorProjection } from './descriptor-projection.js';

export function filterVisibleTopology(topology: SnapshotTopology['topology'], hidden: ReadonlySet<string>) {
  if (!hidden.size) return topology;
  const canvases = topology.canvases.filter(({ value }) => !hidden.has(value.id));
  const canvasIds = new Set(canvases.map(({ value }) => value.id));
  const pages = topology.pages.filter(({ value }) => canvasIds.has(value.canvasId) && !hidden.has(value.id));
  const pageIds = new Set(pages.map(({ value }) => value.id));
  const artboards = topology.artboards.filter(({ value }) => pageIds.has(value.pageId) && !hidden.has(value.id));
  return { canvases, pages, artboards };
}

export function partitionTopology({ manifest, topology }: SnapshotTopology, hidden: ReadonlySet<string>) {
  const { canvases: visibleCanvases, pages: visiblePages, artboards: visibleBoards } = filterVisibleTopology(topology, hidden);
  const boardIds = new Set(visibleBoards.map(({ value }) => value.id));
  const hiddenBoards = topology.artboards.filter(({ value }) => !boardIds.has(value.id));
  const canvasPaths = new Set(visibleCanvases.map(row => row.path));
  const pagePaths = new Set(visiblePages.map(row => row.path));
  const boardPaths = new Set(visibleBoards.map(row => row.path));
  const removed = new Set([
    'design.graph.json',
    ...topology.canvases.filter(row => !canvasPaths.has(row.path)).map(row => row.path),
    ...topology.pages.filter(row => !pagePaths.has(row.path)).map(row => row.path),
    ...hiddenBoards.map(row => row.path),
  ]);
  const changed = new Map<string, DescriptorProjection>();
  const retain = (path: string, projection?: DescriptorProjection) => {
    if (projection) changed.set(path, projection);
  };
  retain('design.manifest.json', projectDescriptor(manifest, 'canvases', manifest.canvases, path => canvasPaths.has(path)));
  for (const { path, value } of visibleCanvases) {
    retain(path, projectDescriptor(value, 'pagePaths', value.pagePaths, path => pagePaths.has(path)));
  }
  for (const { path, value } of visiblePages) {
    retain(path, projectDescriptor(value, 'artboardPaths', value.artboardPaths, path => boardPaths.has(path)));
  }
  for (const { path, value } of visibleBoards) {
    retain(path, projectDescriptor(value, 'transitions', value.transitions, transition => boardIds.has(transition.targetArtboardId)));
  }
  return { removed, changed, hiddenBoards, visibleBoards };
}

async function filterDependencies(reader: SnapshotReader, manifest: SnapshotTopology['manifest'],
 split: ReturnType<typeof partitionTopology>, sourceChunk?: SnapshotReadOptions['sourceChunk']) {
  const roots = (boards: typeof split.visibleBoards) => [...new Set(boards.flatMap(({ value }) =>
    [value.entrypoint.path, value.scenario.fixturePath].filter((path): path is string => Boolean(path))))];
  const hiddenRoots = roots(split.hiddenBoards);
  if (!hiddenRoots.length) return;
  const visibleRoots = roots(split.visibleBoards);
  const componentDirs = localComponentDirs(manifest.componentDirs);
  const exclusiveRoots = hiddenRoots.filter(path => !visibleRoots.includes(path));
  for (const path of exclusiveRoots) {
    // Responsive artboards may render the same template. Source archives are separately blocked while trash is open.
    split.removed.add(path);
    split.removed.add(screenRecipePath(path));
  }
  if (sourceChunk) {
    const target = sourceChunk.path;
    if (split.removed.has(target)) return;
    const selected = roots(split.visibleBoards.filter(({ value }) => value.id === sourceChunk.artboardId));
    const reachable = (paths: string[]) => renderClosureIncludes(reader, paths, target, componentDirs);
    if (!await reachable([...selected, ...visibleRoots]) && await reachable(hiddenRoots)) {
      split.removed.add(target);
    }
    return;
  }
  const closure = async (paths: string[]) => collectRenderClosure(reader, paths, componentDirs);
  const [hidden, visible] = await Promise.all([closure(hiddenRoots), closure(visibleRoots)]);
  for (const path of hidden.keys()) if (!visible.has(path)) split.removed.add(path);
}

export async function projectVisibleSnapshot(reader: SnapshotReader, hidden: EntityIdentity[], visibilityVersion: number,
 sourceChunk?: SnapshotReadOptions['sourceChunk']): Promise<SnapshotReader> {
  if (!hidden.length) return { ...reader, visibilityVersion };
  const raw = await readSnapshotTopology(reader);
  const hiddenIds = new Set(hidden.map(row => row.entityId));
  const split = partitionTopology(raw, hiddenIds);
  if (sourceChunk && !split.visibleBoards.some(({ value }) => value.id === sourceChunk.artboardId)) {
    throw new DesignError('missing_reference', 'Artboard does not exist in this revision');
  }
  await filterDependencies(reader, raw.manifest, split, sourceChunk);
  const { removed, changed } = split;
  const files = reader.record.files.filter(file => !removed.has(file.path)).map(file => {
    const projection = changed.get(file.path);
    return projection ? { ...file, hash: projection.hash, size: projection.bytes.length } : file;
  });
  const members = new Map(files.map(file => [file.path, file]));
  const coverage = { ...reader.record.coverage, warnings: reader.record.coverage.warnings.filter(warning =>
    (!warning.path || !removed.has(warning.path)) && (!warning.targetId || !hiddenIds.has(warning.targetId))) };
  const readBytes = async (path: string): Promise<Uint8Array> => {
    if (!members.has(path)) throw new DesignError('missing_reference', 'Resource unavailable.');
    const replacement = changed.get(path)?.bytes;
    return replacement ? new Uint8Array(replacement) : reader.readBytes(path);
  };
  return {
    visibilityVersion, record: { ...reader.record, files, coverage }, members,
    readBytes,
    async readWindow(path, offset, length, text) {
      if (!members.has(path)) throw new DesignError('missing_reference', 'Resource unavailable.');
      const replacement = changed.get(path)?.bytes;
      if (replacement) return verifiedSourceWindow(replacement.length, offset, length, text, async consume => {
        const bytes = Buffer.from(replacement.buffer, replacement.byteOffset, replacement.byteLength);
        for (let start = 0; start < bytes.length; start += 64 * 1024) await consume(bytes.subarray(start, start + 64 * 1024));
      });
      if (!reader.readWindow) throw unavailableWindow();
      return reader.readWindow(path, offset, length, text);
    },
    async verifyFile(path) {
      if (!members.has(path)) throw new DesignError('missing_reference', 'Resource unavailable.');
      if (changed.has(path)) return;
      if (reader.verifyFile) await reader.verifyFile(path);
      else await reader.readBytes(path);
    },
    async readFile(path) {
      const bytes = await readBytes(path);
      return { path, content: Buffer.from(bytes).toString('utf8'), hash: members.get(path)?.hash ?? hashBytes(bytes) };
    },
  };
}

function unavailableWindow() {
  return new DesignError('snapshot_unavailable', 'A verified source byte window is unavailable');
}
