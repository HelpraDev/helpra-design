import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DesignError } from '../contracts/common.js';
import {
  MAX_ARTBOARD_TRANSITIONS,
  listScreenTransitionsInputSchema,
  setScreenTransitionsInputSchema,
  type ArtboardTransitionsPatch,
  type ListScreenTransitionsInput,
  type ListScreenTransitionsOutput,
  type ScreenTransition,
  type ScreenTransitionItem,
  type ScreenTransitionMutationEntry,
  type SetScreenTransitionsInput,
  type SetScreenTransitionsOutput,
} from '../contracts/screen-transition.js';
import type { OperationActor } from '../contracts/operations.js';
import {
  artboardSchema,
  type ApplyChangesInput,
  type Artboard,
  type ProjectTopology,
  type WorkspaceService,
} from '../contracts/project.js';
import { descriptorText, parseDescriptor } from './format.js';
import { readSnapshotTopology } from './snapshot-topology.js';

export function normalizeTransitionMutations(
  input: ReturnType<typeof setScreenTransitionsInputSchema.parse>,
): ScreenTransitionMutationEntry[] {
  if (input.transitions && input.transitions.length > 0) return input.transitions;
  if (!input.artboardId) {
    throw new DesignError('invalid_input', 'Provide artboardId or transitions');
  }
  return [{
    artboardId: input.artboardId,
    ...(input.transitionId ? { transitionId: input.transitionId } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.instanceId ? { instanceId: input.instanceId } : {}),
    ...(input.selector ? { selector: input.selector } : {}),
    targetArtboardId: input.targetArtboardId ?? null,
    ...(input.label !== undefined ? { label: input.label } : {}),
  }];
}

function sameTrigger(
  existing: ScreenTransition,
  entry: Pick<ScreenTransitionMutationEntry, 'nodeId' | 'instanceId' | 'selector'>,
): boolean {
  if (entry.nodeId) {
    return existing.nodeId === entry.nodeId
      && (existing.instanceId ?? undefined) === (entry.instanceId ?? undefined);
  }
  if (entry.selector) {
    return !existing.nodeId && existing.selector === entry.selector;
  }
  return false;
}

export function applyTransitionEntriesToBoard(
  board: Artboard,
  entries: readonly ScreenTransitionMutationEntry[],
  updatedBy: string,
  nowIso: string,
): { nextBoard: Artboard; changed: boolean } {
  const currentList = board.transitions ?? [];
  const nextList: ScreenTransition[] = currentList.map((item) => ({ ...item }));

  for (const entry of entries) {
    if (entry.targetArtboardId === null) {
      for (let i = nextList.length - 1; i >= 0; i--) {
        const candidate = nextList[i];
        if (!candidate) continue;
        const matched = entry.transitionId
          ? candidate.id === entry.transitionId
          : sameTrigger(candidate, entry);
        if (matched) nextList.splice(i, 1);
      }
      continue;
    }

    if (entry.targetArtboardId === board.id) {
      throw new DesignError('invalid_input', 'Screen transition target must be a different artboard', {
        artboardId: board.id,
        targetArtboardId: entry.targetArtboardId,
      });
    }

    const existingIndex = nextList.findIndex((candidate) =>
      (entry.transitionId ? candidate.id === entry.transitionId : false)
      || sameTrigger(candidate, entry),
    );
    const trimmedLabel = typeof entry.label === 'string' ? entry.label.trim() : '';
    const existing = existingIndex >= 0 ? nextList[existingIndex] : undefined;
    const nextTransition: ScreenTransition = {
      id: entry.transitionId ?? existing?.id ?? `tr-${randomUUID()}`,
      ...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
      ...(entry.instanceId ? { instanceId: entry.instanceId } : {}),
      ...(entry.selector ? { selector: entry.selector } : {}),
      targetArtboardId: entry.targetArtboardId,
      ...(trimmedLabel ? { label: trimmedLabel } : {}),
      updatedAt: nowIso,
      updatedBy,
    };

    if (existingIndex >= 0) {
      nextList[existingIndex] = nextTransition;
    } else {
      if (nextList.length >= MAX_ARTBOARD_TRANSITIONS) {
        throw new DesignError('resource_limit', `Artboard cannot exceed ${MAX_ARTBOARD_TRANSITIONS} screen transitions`, {
          artboardId: board.id,
        });
      }
      nextList.push(nextTransition);
    }
  }

  const unchanged = isDeepStrictEqual(currentList, nextList);
  if (unchanged) return { nextBoard: board, changed: false };

  const nextBoard: Artboard = { ...board };
  if (nextList.length === 0) delete nextBoard.transitions;
  else nextBoard.transitions = nextList;
  return { nextBoard, changed: true };
}

export function buildTransitionItems(topology: ProjectTopology): ScreenTransitionItem[] {
  const canvasesById = new Map(topology.canvases.map(({ value }) => [value.id, value]));
  const pagesById = new Map(topology.pages.map(({ value }) => [value.id, value]));
  const artboardsById = new Map(topology.artboards.map(({ value }) => [value.id, value]));

  const sorted = [...topology.artboards].sort((left, right) => {
    const leftPage = pagesById.get(left.value.pageId);
    const rightPage = pagesById.get(right.value.pageId);
    const leftCanvas = leftPage ? canvasesById.get(leftPage.canvasId) : undefined;
    const rightCanvas = rightPage ? canvasesById.get(rightPage.canvasId) : undefined;
    const canvasDelta = (leftCanvas?.order ?? 0) - (rightCanvas?.order ?? 0);
    if (canvasDelta !== 0) return canvasDelta;
    const pageDelta = (leftPage?.order ?? 0) - (rightPage?.order ?? 0);
    if (pageDelta !== 0) return pageDelta;
    return left.value.order - right.value.order;
  });

  const items: ScreenTransitionItem[] = [];
  for (const { value: board } of sorted) {
    if (!board.transitions?.length) continue;
    const page = pagesById.get(board.pageId);
    const canvas = page ? canvasesById.get(page.canvasId) : undefined;
    for (const transition of board.transitions) {
      const targetBoard = artboardsById.get(transition.targetArtboardId);
      const targetPage = targetBoard ? pagesById.get(targetBoard.pageId) : undefined;
      const targetCanvas = targetPage ? canvasesById.get(targetPage.canvasId) : undefined;
      items.push({
        id: transition.id,
        artboardId: board.id,
        artboardName: board.name,
        pageId: page?.id ?? board.pageId,
        pageName: page?.name ?? '',
        canvasId: canvas?.id ?? '',
        canvasName: canvas?.name ?? '',
        nodeId: transition.nodeId ?? null,
        instanceId: transition.instanceId ?? null,
        selector: transition.selector ?? null,
        targetArtboardId: transition.targetArtboardId,
        targetArtboardName: targetBoard?.name ?? null,
        targetPageId: targetPage?.id ?? targetBoard?.pageId ?? null,
        targetCanvasId: targetCanvas?.id ?? null,
        targetExists: Boolean(targetBoard),
        label: transition.label ?? null,
        updatedAt: transition.updatedAt ?? null,
        updatedBy: transition.updatedBy ?? null,
      });
    }
  }
  return items;
}

export async function listScreenTransitions(
  workspace: WorkspaceService,
  rawInput: ListScreenTransitionsInput,
  publishedRevision?: string,
): Promise<ListScreenTransitionsOutput> {
  const input = parseDescriptor(rawInput, 'screen transitions list request', listScreenTransitionsInputSchema);
  const revision = input.contentRevision ?? publishedRevision;
  let manifest: { projectId: string };
  let topology: ProjectTopology;
  let contentRevision: string;
  const cachedLive = !revision && workspace.readLiveApprovalTopology
    ? await workspace.readLiveApprovalTopology(input.workingCopyId)
    : undefined;
  if (cachedLive) {
    manifest = cachedLive.manifest;
    topology = cachedLive.topology;
    contentRevision = cachedLive.contentRevision;
  } else {
    const reader = await workspace.openSnapshot(input.workingCopyId, revision, {
      readOnly: true,
      ...(publishedRevision && !input.contentRevision ? { requireSaved: true } : {}),
    });
    const read = await readSnapshotTopology(reader);
    manifest = read.manifest;
    topology = read.topology;
    contentRevision = reader.record.contentRevision;
  }

  const allItems = buildTransitionItems(topology);
  const transitions = allItems.filter((item) =>
    (!input.artboardId || item.artboardId === input.artboardId)
    && (!input.targetArtboardId || item.targetArtboardId === input.targetArtboardId)
    && (!input.canvasId || item.canvasId === input.canvasId)
    && (!input.pageId || item.pageId === input.pageId),
  );
  return {
    projectId: manifest.projectId,
    workingCopyId: input.workingCopyId,
    contentRevision,
    total: transitions.length,
    transitions,
  };
}

export async function setScreenTransitions(
  workspace: WorkspaceService,
  rawInput: SetScreenTransitionsInput,
  actor: OperationActor,
): Promise<SetScreenTransitionsOutput> {
  if (workspace.applyScreenTransitions) {
    return workspace.applyScreenTransitions(rawInput, actor);
  }
  const input = parseDescriptor(rawInput, 'screen transitions mutation request', setScreenTransitionsInputSchema);
  const entries = normalizeTransitionMutations(input);
  const expectedRevision = input.expectedRevision ?? (await workspace.revision(input.workingCopyId)).contentRevision;
  let reader;
  try {
    reader = await workspace.openSnapshot(input.workingCopyId, expectedRevision);
  } catch (error) {
    if (error instanceof DesignError && error.code === 'snapshot_unavailable') {
      const current = await workspace.revision(input.workingCopyId);
      if (current.contentRevision !== expectedRevision) {
        throw new DesignError('source_conflict', 'Source changed before updating screen transitions', {
          currentRevision: current.contentRevision,
          diff: [],
        });
      }
    }
    throw error;
  }
  const { topology } = await readSnapshotTopology(reader);
  const boardsById = new Map(topology.artboards.map((entry) => [entry.value.id, entry]));
  for (const entry of entries) {
    if (!boardsById.has(entry.artboardId)) {
      throw new DesignError('missing_reference', 'Unknown source artboard for screen transition', { artboardId: entry.artboardId });
    }
    if (entry.targetArtboardId !== null && !boardsById.has(entry.targetArtboardId)) {
      throw new DesignError('missing_reference', 'Unknown target artboard for screen transition', { targetArtboardId: entry.targetArtboardId });
    }
  }

  const grouped = new Map<string, ScreenTransitionMutationEntry[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.artboardId) ?? [];
    list.push(entry);
    grouped.set(entry.artboardId, list);
  }

  const updatedBy = input.updatedBy?.trim() || actor.kind;
  const nowIso = new Date().toISOString();
  const changes: ApplyChangesInput['changes'] = [];
  const updatedArtboards: ArtboardTransitionsPatch[] = [];
  const nextTopology: ProjectTopology = {
    canvases: topology.canvases,
    pages: topology.pages,
    artboards: topology.artboards.map((entry) => {
      const boardEntries = grouped.get(entry.value.id);
      if (!boardEntries) return entry;
      const { nextBoard, changed } = applyTransitionEntriesToBoard(entry.value, boardEntries, updatedBy, nowIso);
      updatedArtboards.push({ artboardId: nextBoard.id, transitions: nextBoard.transitions ?? [] });
      if (!changed) return entry;
      const validated = parseDescriptor(nextBoard, entry.path, artboardSchema);
      const original = reader.members.get(entry.path);
      changes.push({
        path: entry.path,
        expectedHash: original?.hash ?? null,
        content: descriptorText(validated),
      });
      return { path: entry.path, value: validated };
    }),
  };

  const affectedIds = new Set(grouped.keys());
  const transitions = buildTransitionItems(nextTopology).filter((item) => affectedIds.has(item.artboardId));

  if (changes.length === 0) {
    return {
      workingCopyId: input.workingCopyId,
      previousRevision: expectedRevision,
      contentRevision: expectedRevision,
      changedPaths: [],
      beforeSnapshot: expectedRevision,
      afterSnapshot: expectedRevision,
      impact: { artboardIds: [] },
      diagnostics: [],
      updatedArtboards,
      transitions,
    };
  }

  const singleArtboardId = grouped.size === 1 ? [...grouped.keys()][0] : undefined;
  const result = await workspace.applyFiles({
    workingCopyId: input.workingCopyId,
    operationId: input.operationId ?? `screen-transitions-${randomUUID()}`,
    expectedRevision,
    changes,
    changeScope: singleArtboardId ? { kind: 'artboard', artboardId: singleArtboardId } : { kind: 'project' },
  });
  return { ...result, updatedArtboards, transitions };
}
