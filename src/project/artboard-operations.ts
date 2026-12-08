import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { DEFAULT_ARTBOARD_BORDER_RADIUS } from '../contracts/artboard-appearance.js';
import { artboardPresets, type createArtboardInputSchema, type duplicateArtboardInputSchema, type setArtboardReferenceInputSchema } from '../contracts/artboard-topology.js';
import type { ApplyChangesResult, Artboard, WorkspaceService } from '../contracts/project.js';
import { artboardSchema } from '../contracts/project.js';
import { descriptorText } from './format.js';
import { readSnapshotTopology } from './snapshot-topology.js';
import { mutateTopologyBatch } from './topology.js';
import { updateArtboardProperties } from './artboard-properties.js';

export interface ArtboardMutationResult extends ApplyChangesResult { artboardId: string }

export async function createArtboard(workspace: WorkspaceService, input: z.output<typeof createArtboardInputSchema>): Promise<ArtboardMutationResult> {
  const { workingCopyId, expectedRevision, operationId, pageId, cloneFromArtboardId, cloneContent, preset, mode, composition, ...appearance } = input;
  if (!cloneFromArtboardId && (mode === 'recipe') !== (composition !== undefined)) {
    throw new DesignError('invalid_input', 'Recipe mode requires a composition; empty sketch mode uses an empty document');
  }
  const viewport = appearance.viewport ?? (preset ? artboardPresets[preset] : cloneFromArtboardId ? undefined : artboardPresets.desktop);
  const value = { ...appearance, viewport, ...(cloneFromArtboardId ? { cloneContent } : {
    borderRadius: appearance.borderRadius ?? DEFAULT_ARTBOARD_BORDER_RADIUS, emptySketch: mode === 'empty_sketch', composition,
  }) };
  return singleArtboard(await mutateTopologyBatch(workspace, { workingCopyId, expectedRevision, operationId, steps: [{
    kind: cloneFromArtboardId ? 'duplicate' : 'create', entity: 'artboard', id: cloneFromArtboardId, parentId: pageId, value,
  }] }));
}

export async function duplicateArtboard(workspace: WorkspaceService, input: z.output<typeof duplicateArtboardInputSchema>): Promise<ArtboardMutationResult> {
  const { workingCopyId, expectedRevision, operationId, sourceArtboardId, targetPageId, ...value } = input;
  return singleArtboard(await mutateTopologyBatch(workspace, { workingCopyId, expectedRevision, operationId, steps: [{
    kind: 'duplicate', entity: 'artboard', id: sourceArtboardId, parentId: targetPageId, value: Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)),
  }] }));
}

function singleArtboard(result: Awaited<ReturnType<typeof mutateTopologyBatch>>): ArtboardMutationResult {
  const id = result.steps[0]?.[0]?.id;
  if (!id) throw new DesignError('service_unavailable', 'Artboard operation produced no ID');
  return { ...result, artboardId: id };
}

export function referenceArtboards(boards: readonly { value: Artboard }[]) {
  return boards.flatMap(({ value: board }) => board.reference?.enabled ? [{
    artboardId: board.id, name: board.name, theme: board.theme, viewport: board.viewport,
    referenceNote: board.reference.note, entrypointPath: board.entrypoint.path,
  }] : []);
}
export type ReferenceArtboard = ReturnType<typeof referenceArtboards>[number];

export async function setArtboardReference(workspace: WorkspaceService, input: z.output<typeof setArtboardReferenceInputSchema>, actor: 'agent' | 'human') {
  const { workingCopyId, operationId = `artboard-reference-${randomUUID()}`, isReference, referenceNote } = input;
  if (input.artboardId && workspace.applyArtboardAppearance) {
    return workspace.applyArtboardAppearance({ workingCopyId, operationId, expectedRevision: input.expectedRevision, artboardId: input.artboardId, isReference, referenceNote }, actor);
  }
  const expectedRevision = input.expectedRevision ?? (await workspace.revision(workingCopyId)).contentRevision;
  const reader = await workspace.openSnapshot(workingCopyId, expectedRevision);
  const { topology } = await readSnapshotTopology(reader);
  const ids = new Set(input.artboardIds ?? (input.artboardId ? [input.artboardId] : []));
  const boards = topology.artboards.filter(({ value }) => ids.has(value.id));
  if (boards.length !== ids.size) throw new DesignError('missing_reference', 'Unknown artboard reference target');
  const changes = boards.map(({ path, value }) => {
    // Use the source revision timestamp to keep retries byte-identical.
    const next = updateArtboardProperties(value, { isReference, referenceNote }, [], actor, reader.record.createdAt);
    return { path, expectedHash: reader.members.get(path)?.hash ?? null, content: descriptorText(artboardSchema.parse(next)) };
  });
  return workspace.applyFiles({ workingCopyId, operationId, expectedRevision, changeScope: { kind: 'project' }, changes });
}
