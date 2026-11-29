import { DesignError } from '../contracts/common.js';
import {
  annotationListInputSchema, annotationMutationInputSchema, canvasAnnotationSchema,
  type AnnotationListInput, type AnnotationListResult, type AnnotationMutationInput,
} from '../contracts/annotations.js';
import type { AnnotationMutationResult } from '../contracts/operations.js';
import { pageSchema, type WorkspaceService } from '../contracts/project.js';
import { descriptorText, getTopology, parseDescriptor } from './format.js';
import { hashBytes } from './paths.js';

export async function listAnnotations(workspace: WorkspaceService, rawInput: AnnotationListInput): Promise<AnnotationListResult> {
  const input = parseDescriptor(rawInput, 'annotation list request', annotationListInputSchema);
  const contentRevision = input.contentRevision ?? (await workspace.revision(input.workingCopyId)).contentRevision;
  const topology = await getTopology(workspace, input.workingCopyId, contentRevision);
  const page = topology.pages.find((entry) => entry.value.id === input.pageId);
  if (!page) throw new DesignError('missing_reference', 'Unknown page target', { targetId: input.pageId });
  return { workingCopyId: input.workingCopyId, pageId: input.pageId, contentRevision, annotations: page.value.annotations ?? [] };
}

export async function mutateAnnotation(workspace: WorkspaceService, rawInput: AnnotationMutationInput): Promise<AnnotationMutationResult> {
  const input = parseDescriptor(rawInput, 'annotation mutation request', annotationMutationInputSchema);
  // Read the original payload even on retries: receipts compare the base-derived file transaction.
  let topology;
  try { topology = await getTopology(workspace, input.workingCopyId, input.expectedRevision); }
  catch (error) {
    if (error instanceof DesignError && error.code === 'snapshot_unavailable') {
      const current = await workspace.revision(input.workingCopyId);
      if (current.contentRevision !== input.expectedRevision) throw new DesignError('source_conflict', 'Source changed before the annotation operation', { currentRevision: current.contentRevision, diff: [] });
    }
    throw error;
  }
  const page = topology.pages.find((entry) => entry.value.id === input.pageId);
  if (!page) throw new DesignError('missing_reference', 'Unknown page target', { targetId: input.pageId });
  const original = await workspace.readFile(input.workingCopyId, page.path, input.expectedRevision);
  const annotations = [...(page.value.annotations ?? [])];
  const annotationId = input.kind === 'create'
    ? `annotation-${hashBytes(JSON.stringify([input.workingCopyId, input.operationId, input.pageId])).slice(7, 39)}`
    : input.id;
  const index = annotations.findIndex((annotation) => annotation.id === annotationId);
  if (input.kind === 'create') {
    if (index !== -1) throw new DesignError('duplicate_id', 'Generated annotation ID already exists', { targetId: annotationId });
    annotations.push({ ...input.value, id: annotationId });
  } else {
    const target = annotations[index];
    if (!target) throw new DesignError('missing_reference', 'Unknown annotation target', { pageId: input.pageId, targetId: annotationId });
    if (input.kind === 'delete') annotations.splice(index, 1);
    else annotations[index] = parseDescriptor({ ...target, ...input.value }, 'annotation value', canvasAnnotationSchema);
  }
  const content = descriptorText(parseDescriptor({ ...page.value, annotations }, page.path, pageSchema));
  const result = await workspace.applyFiles({
    workingCopyId: input.workingCopyId, operationId: input.operationId, expectedRevision: input.expectedRevision,
    changes: [{ path: page.path, expectedHash: original.hash, content }], changeScope: { kind: 'project' },
  });
  return { ...result, pageId: input.pageId, annotationId };
}
