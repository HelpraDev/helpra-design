import { DesignError } from '../contracts/common.js';
import {
  listArtboardApprovalsInputSchema,
  type ArtboardApproval,
  type ArtboardApprovalCounts,
  type ArtboardApprovalItem,
  type ArtboardApprovalStatus,
  type ListArtboardApprovalsInput,
  type ListArtboardApprovalsOutput,
  type SetArtboardApprovalInput,
  type SetArtboardApprovalOutput,
} from '../contracts/artboard-approval.js';
import type { OperationActor } from '../contracts/operations.js';
import {
  type ProjectTopology,
  type WorkspaceService,
} from '../contracts/project.js';
import { parseDescriptor } from './format.js';
import { approvalRevision, overlayApprovals } from './approval-state.js';
import { workspaceApprovals } from './workflow/projection.js';
import { readSnapshotTopology } from './snapshot-topology.js';
import { approvalVersion } from './approval-version.js';
import { ownProperty } from '../shared/own-property.js';

export function effectiveApprovalStatus(approval?: ArtboardApproval | null): ArtboardApprovalStatus {
  return approval?.status ?? 'in_progress';
}

export function buildApprovalItems(topology: ProjectTopology, versions?: Readonly<Record<string, number>>): ArtboardApprovalItem[] {
  const canvasesById = new Map(topology.canvases.map(({ value }) => [value.id, value]));
  const pagesById = new Map(topology.pages.map(({ value }) => [value.id, value]));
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
  return sorted.map(({ value: board }) => {
    const page = pagesById.get(board.pageId);
    const canvas = page ? canvasesById.get(page.canvasId) : undefined;
    const approval = board.approval ?? null;
    const pageName = page?.name ?? '';
    return {
      canvasId: canvas?.id ?? '',
      canvasName: canvas?.name ?? '',
      pageId: page?.id ?? board.pageId,
      pageName,
      pageTitle: pageName,
      artboardId: board.id,
      artboardName: board.name,
      title: board.name,
      x: board.position.x,
      y: board.position.y,
      width: board.viewport.width,
      height: board.viewport.height,
      status: effectiveApprovalStatus(approval),
      explicitStatus: approval?.status ?? null,
      comment: approval?.note ?? null,
      updatedAt: approval?.updatedAt ?? null,
      updatedBy: approval?.updatedBy ?? null,
      approvalVersion: approvalVersion(approval, ownProperty(versions, board.id)),
      approval,
    };
  });
}

export function countArtboardApprovals(
  items: readonly Pick<ArtboardApprovalItem, 'status'>[],
): ArtboardApprovalCounts {
  const counts: ArtboardApprovalCounts = {
    pending_approval: 0,
    in_progress: 0,
    needs_rework: 0,
    approved: 0,
    total: items.length,
  };
  for (const item of items) {
    counts[item.status] += 1;
  }
  return counts;
}

export function countTopologyApprovals(topology: ProjectTopology): ArtboardApprovalCounts {
  return countArtboardApprovals(
    topology.artboards.map(({ value }) => ({ status: effectiveApprovalStatus(value.approval) })),
  );
}

export async function listArtboardApprovals(
  workspace: WorkspaceService,
  rawInput: ListArtboardApprovalsInput,
  publishedRevision?: string,
): Promise<ListArtboardApprovalsOutput> {
  const input = parseDescriptor(rawInput, 'artboard approvals list request', listArtboardApprovalsInputSchema);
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
  const entry = !publishedRevision && (await workspace.listWorkingCopies()).find(copy => copy.workingCopyId === input.workingCopyId);
  const review = entry ? await workspaceApprovals(workspace, input.workingCopyId, entry.rootPath) : undefined;
  const state = review?.state ?? { version: 1 as const, sequence: 0, approvals: {}, receipts: {} };
  const allItems = buildApprovalItems(overlayApprovals(topology, state), state.approvalVersions);
  const scoped = allItems.filter((item) =>
    (!input.canvasId || item.canvasId === input.canvasId)
    && (!input.pageId || item.pageId === input.pageId),
  );
  const counts = countArtboardApprovals(scoped);
  const allowedStatuses = input.status
    ? new Set(Array.isArray(input.status) ? input.status : [input.status])
    : null;
  const query = input.search?.trim().toLowerCase() ?? '';
  const artboards = scoped.filter((item) => {
    if (allowedStatuses && !allowedStatuses.has(item.status)) return false;
    if (!query) return true;
    return [item.title, item.artboardId, item.pageTitle, item.canvasName, item.comment ?? '']
      .some((field) => field.toLowerCase().includes(query));
  });
  return {
    projectId: manifest.projectId,
    workingCopyId: input.workingCopyId,
    contentRevision,
    reviewRevision: review?.reviewRevision ?? approvalRevision(state, topology),
    reviewSequence: state.sequence,
    counts,
    artboards,
  };
}

export async function setArtboardApproval(
  workspace: WorkspaceService,
  rawInput: SetArtboardApprovalInput,
  actor: OperationActor,
): Promise<SetArtboardApprovalOutput> {
  if (!workspace.applyArtboardApproval) throw new DesignError('service_unavailable', 'Artboard approval storage is unavailable');
  return workspace.applyArtboardApproval(rawInput, actor);
}
