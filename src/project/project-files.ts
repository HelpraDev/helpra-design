import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { layoutPageInputSchema, patchFilesInputSchema } from '../contracts/project-files.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { ApplyChangesInput, Artboard, WorkspaceService } from '../contracts/project.js';
import { manifestSchema } from '../contracts/project.js';
import { componentChangePath } from './project-component-dirs.js';
import { mutateTopologyBatch } from './topology.js';
import { readDescriptor, readSnapshotTopology } from './snapshot-topology.js';

const patchable = /\.(?:html?|css|[cm]?[jt]sx?|json|md)$/i;

export async function patchFiles(workspace: WorkspaceService, input: z.output<typeof patchFilesInputSchema>) {
  return workspace.applyFiles(await prepareFilePatch(await workspace.openSnapshot(input.workingCopyId, input.expectedRevision), input));
}

export async function prepareFilePatch(reader: Pick<SnapshotReader, 'readFile'>, input: z.output<typeof patchFilesInputSchema>): Promise<ApplyChangesInput> {
  const manifest = await readDescriptor(reader, 'design.manifest.json', manifestSchema);
  const paths = new Set<string>();
  const changes = [];
  for (const patch of input.patches) {
    const path = componentChangePath(manifest, patch.path);
    if (!patchable.test(path) || paths.has(path.toLowerCase())) throw new DesignError('invalid_input', 'Provide one patch per supported text file', { path });
    paths.add(path.toLowerCase());
    const before = await reader.readFile(path);
    if (patch.expectedHash && patch.expectedHash !== before.hash) throw new DesignError('file_conflict', 'File changed before applying text hunks', { path });
    let content = before.content;
    for (const hunk of patch.hunks) {
      const first = content.indexOf(hunk.oldText);
      if (first === -1 || !hunk.replaceAll && first !== content.lastIndexOf(hunk.oldText)) {
        throw new DesignError('patch_conflict', 'Text hunk must match exactly once unless replaceAll is enabled', { path });
      }
      content = hunk.replaceAll ? content.replaceAll(hunk.oldText, () => hunk.newText)
        : content.slice(0, first) + hunk.newText + content.slice(first + hunk.oldText.length);
      if (Buffer.byteLength(content) > 8 * 1024 * 1024) throw new DesignError('resource_limit', 'Patched text exceeds 8 MiB', { path });
    }
    changes.push({ path, content, expectedHash: before.hash });
  }
  return { workingCopyId: input.workingCopyId, operationId: input.operationId, expectedRevision: input.expectedRevision,
    changes, changeScope: input.changeScope, threadRefs: input.threadRefs };
}

export async function applyProjectFiles(workspace: WorkspaceService, input: ApplyChangesInput) {
  if (!input.changes.some(change => change.path.startsWith('@component-dir/'))) return workspace.applyFiles(input);
  const reader = await workspace.openSnapshot(input.workingCopyId, input.expectedRevision);
  const manifest = await readDescriptor(reader, 'design.manifest.json', manifestSchema);
  return workspace.applyFiles({ ...input, changes: input.changes.map(change => ({ ...change, path: componentChangePath(manifest, change.path) })) });
}

function flowOrder(boards: Artboard[]): Artboard[] {
  const remaining = new Map(boards.map(board => [board.id, board]));
  const indegree = new Map(boards.map(board => [board.id, 0]));
  for (const board of boards) {
    for (const { targetArtboardId } of board.transitions ?? []) {
      const incoming = indegree.get(targetArtboardId);
      if (incoming !== undefined && targetArtboardId !== board.id) indegree.set(targetArtboardId, incoming + 1);
    }
  }
  const sorted: Artboard[] = [];
  while (remaining.size) {
    const next = [...remaining.values()].find(board => !indegree.get(board.id)) ?? remaining.values().next().value;
    if (!next) break;
    remaining.delete(next.id);
    sorted.push(next);
    for (const { targetArtboardId } of next.transitions ?? []) {
      if (remaining.has(targetArtboardId)) indegree.set(targetArtboardId, (indegree.get(targetArtboardId) ?? 1) - 1);
    }
  }
  return sorted;
}

export async function layoutPage(workspace: WorkspaceService, input: z.output<typeof layoutPageInputSchema>, hidden?: ReadonlySet<string>) {
  const { workingCopyId, expectedRevision, pageId, gapX, gapY } = input;
  const operationId = input.operationId ?? `page-layout-${randomUUID()}`;
  const reader = await workspace.openSnapshot(workingCopyId, expectedRevision);
  const { topology } = await readSnapshotTopology(reader);
  if (!topology.pages.some(({ value }) => value.id === pageId)) throw new DesignError('missing_reference', 'Unknown layout page');
  const boards = topology.artboards.flatMap(({ value }) => value.pageId === pageId && !hidden?.has(value.id) ? [value] : []).sort((a, b) => a.order - b.order);
  if (!boards.length) {
    const current = await workspace.revision(workingCopyId);
    if (current.contentRevision !== expectedRevision) throw new DesignError('source_conflict', 'Page revision changed');
    return { pageId, workingCopyId, contentRevision: expectedRevision, positions: [] };
  }

  const rows: (Artboard | undefined)[][] = [];
  if (input.mode === 'flow_horizontal') rows.push(flowOrder(boards));
  else if (input.mode === 'grid') {
    const width = Math.ceil(Math.sqrt(boards.length));
    for (let index = 0; index < boards.length; index += width) rows.push(boards.slice(index, index + width));
  } else {
    const groups = new Map<string, Artboard[][]>();
    const themes = [...new Set(boards.map(board => board.theme))].sort((a, b) => Number(b === 'light') - Number(a === 'light') || a.localeCompare(b));
    for (const board of boards) {
      const key = board.name.replace(/(?:[\s/–-]+(?:light|dark|светлая|тёмная))$/i, '').trim().toLowerCase();
      const group = groups.get(key) ?? themes.map(() => []);
      group[themes.indexOf(board.theme)]?.push(board);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      for (let index = 0; index < Math.max(...group.map(column => column.length)); index++) rows.push(group.map(column => column[index]));
    }
  }

  const widths: number[] = [];
  for (const row of rows) row.forEach((board, index) => { widths[index] = Math.max(widths[index] ?? 0, board?.viewport.width ?? 0); });
  let y = 0;
  const positions = rows.flatMap(row => {
    let x = 0;
    const points = row.flatMap((board, index) => {
      const point = { x, y };
      x += (widths[index] ?? 0) + gapX;
      return board ? [{ artboardId: board.id, ...point }] : [];
    });
    y += Math.max(...row.map(board => board?.viewport.height ?? 0)) + gapY;
    return points;
  });
  const result = await mutateTopologyBatch(workspace, { workingCopyId, operationId, expectedRevision,
    steps: positions.map(({ artboardId, ...position }) => ({ kind: 'move', entity: 'artboard', id: artboardId, value: { position } })) });
  return { ...result, pageId, positions };
}
