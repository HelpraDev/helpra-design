import { isEmptySketch } from '../project/artboard-source.js';
import type { Artboard } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { referenceArtboards } from '../project/artboard-operations.js';
import { projectComponentDirs } from '../project/project-component-dirs.js';
import { encodeTopologyCursor, topologyContinuation } from './context-cursor.js';
import { DesignError } from '../contracts/common.js';
import type { OperationInput, ContextResult } from '../contracts/operations.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { DesignService } from '../system/index.js';
import { readSnapshotTopology, readSnapshotTopologyPage } from '../project/snapshot-topology.js';
import { overlayApprovals, readApprovalState } from '../project/approval-state.js';
import { countTopologyApprovals } from '../project/artboard-approvals.js';
import { pinnedContext } from './context-pinned.js';
import type { RendererService } from '../contracts/render.js';
import type { PublicationMetadata } from '../contracts/publication.types.js';

const sketchArtboards = (reader: SnapshotReader, artboards: readonly { value: Artboard }[]) => artboards.flatMap(({ value }) =>
  isEmptySketch(reader, value.entrypoint.path)
    ? [{ artboardId: value.id, isEmptySketch: true as const, viewport: value.viewport, theme: value.theme, background: value.background }] : []);

function offset(cursor?: string): number {
  if (!cursor) return 0;
  const text = Buffer.from(cursor, 'base64url').toString();
  if (!/^context:\d+$/.test(text)) throw new DesignError('invalid_input', 'Invalid context cursor.');
  const value = Number(text.slice(8));
  if (!Number.isSafeInteger(value)) throw new DesignError('invalid_input', 'Invalid context cursor.');
  return value;
}


async function topologyPage(workspace: WorkspaceService, input: OperationInput<'design_get_context'>, revision: string, start: number, requireSaved: boolean, design: DesignService, published = false): Promise<ContextResult> {
  const registered = (await workspace.listWorkingCopies()).find((entry) => entry.workingCopyId === input.workingCopyId);
  if (!registered) throw new DesignError('project_not_registered', 'Open this working copy before reading topology');
  const reader = await workspace.openSnapshot(input.workingCopyId, revision, { requireSaved });
  const compact = input.topologyView === 'compact';
  const page = compact ? await readSnapshotTopologyPage(reader, start, input.limit ?? 50) : await readSnapshotTopology(reader);
  const { manifest } = page;
  const review = published ? undefined : await readApprovalState(registered.rootPath);
  const topology = review ? overlayApprovals(page.topology, review) : page.topology;
  if (manifest.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved manifest differs from the registered project');
  const entries = [
    ...topology.canvases.map((item) => ({ kind: 'canvases' as const, item })),
    ...topology.pages.map((item) => ({ kind: 'pages' as const, item })),
    ...topology.artboards.map((item) => ({ kind: 'artboards' as const, item })),
  ];
  const total = 'total' in page && typeof page.total === 'number' ? page.total : entries.length;
  if (requireSaved && start >= total) throw new DesignError('invalid_input', 'Topology cursor offset is outside this saved topology.');
  const limit = input.limit ?? 50;
  const selected = compact ? entries : entries.slice(start, start + limit);
  const coverage = { ...reader.record.coverage, warnings: [...reader.record.coverage.warnings] };
  const guide = await design.getGuideIdentity();
  const navigationBoard = input.navigationArtboardId ? topology.artboards.find(({ value }) => value.id === input.navigationArtboardId)?.value : undefined;
  const navigationPage = navigationBoard && topology.pages.find(({ value }) => value.id === navigationBoard.pageId)?.value;
  const navigationSelection = navigationBoard && navigationPage ? { artboardId: navigationBoard.id, pageId: navigationPage.id, canvasId: navigationPage.canvasId } : undefined;
  return {
    guide, projectId: registered.projectId, workingCopyId: registered.workingCopyId, contentRevision: reader.record.contentRevision,
    ...(review ? { reviewSequence: review.sequence } : {}),
    manifest, ...(navigationSelection ? { navigationSelection } : {}), ...(compact ? { topologyView: 'compact' as const } : {}), coverage, warnings: [...reader.record.coverage.warnings], skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' },
    sketchArtboards: sketchArtboards(reader, topology.artboards),
    topology: {
      canvases: selected.filter((entry) => entry.kind === 'canvases').map((entry) => entry.item),
      pages: selected.filter((entry) => entry.kind === 'pages').map((entry) => entry.item),
      artboards: selected.filter((entry) => entry.kind === 'artboards').map((entry) => entry.item),
    }, ...(!compact ? { approvalCounts: countTopologyApprovals(topology) } : {}), total,
    ...(start + limit < total ? { nextCursor: encodeTopologyCursor({ operation: 'design_get_context', detail: 'topology', workingCopyId: registered.workingCopyId, contentRevision: reader.record.contentRevision, offset: start + limit, ...(compact ? { view: 'compact' as const } : {}) }) } : {}),
  };
}

export async function getContext(workspace: WorkspaceService, design: DesignService, input: OperationInput<'design_get_context'>, renderer?: RendererService, publication?: PublicationMetadata): Promise<ContextResult> {
  const detail = input.detail ?? 'summary';
  if (detail === 'implementation' || input.read || input.selector || input.section) {
    if (!renderer) throw new DesignError('service_unavailable', 'Native source resource storage is unavailable');
    return pinnedContext(workspace, design, renderer, input, publication);
  }
  if (input.topologyView && !publication) throw new DesignError('invalid_input', 'Compact topology requires a verified publication');
  const continuation = topologyContinuation(input.cursor);
  if (continuation) {
    if (detail !== 'topology' || continuation.workingCopyId !== input.workingCopyId || continuation.view !== input.topologyView) throw new DesignError('invalid_input', 'Topology cursor belongs to another detail or working copy.');
    if (input.contentRevision && input.contentRevision !== continuation.contentRevision) throw new DesignError('source_conflict', 'Requested revision differs from the saved topology cursor', { currentRevision: continuation.contentRevision });
    return topologyPage(workspace, input, continuation.contentRevision, continuation.offset, true, design, Boolean(publication));
  }
  const topologyStart = detail === 'topology' ? offset(input.cursor) : 0;
  if (detail === 'topology' && (input.contentRevision || publication)) {
    const currentRevision = publication?.contentRevision ?? (await workspace.revision(input.workingCopyId)).contentRevision;
    if (input.contentRevision && input.contentRevision !== currentRevision) throw new DesignError('source_conflict', 'Topology revision changed', { currentRevision });
    return topologyPage(workspace, input, currentRevision, topologyStart, Boolean(publication), design, Boolean(publication));
  }
  if (detail === 'summary' && publication) {
    const reader = await workspace.openSnapshot(input.workingCopyId, publication.contentRevision, { requireSaved: true });
    const { manifest, topology } = await readSnapshotTopology(reader);
    if (manifest.projectId !== publication.projectId) throw new DesignError('source_conflict', 'Saved manifest differs from the published project');
    const guide = await design.getGuideIdentity();
    const { contentRevision, coverage } = reader.record;
    const warnings = [...coverage.warnings];
    return { guide, projectId: manifest.projectId, workingCopyId: input.workingCopyId, contentRevision, manifest,
      coverage: { ...coverage, warnings }, warnings, skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' },
      fileCount: reader.record.files.length, sketchArtboards: sketchArtboards(reader, topology.artboards), referenceArtboards: referenceArtboards(topology.artboards),
      ...(await projectComponentDirs(reader, manifest)) };
  }
  const { project, revision } = await workspace.getProjectRevision(input.workingCopyId);
  const guide = await design.getGuideIdentity();
  const base = { guide, projectId: project.projectId, workingCopyId: project.workingCopyId, contentRevision: revision.contentRevision, manifest: project.manifest, coverage: revision.coverage, warnings: project.diagnostics, skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' } };
  if (detail === 'summary' || detail === 'system') {
    const reader = await workspace.openSnapshot(input.workingCopyId, revision.contentRevision, { readOnly: true });
    const { topology, manifest } = await readSnapshotTopology(reader);
    const metadata = { sketchArtboards: sketchArtboards(reader, topology.artboards), referenceArtboards: referenceArtboards(topology.artboards), ...(await projectComponentDirs(reader, manifest)) };
    if (detail === 'summary') return { ...base, ...metadata, fileCount: revision.files.length };
    return { ...base, ...metadata, ...(await design.getContext({ workingCopyId: input.workingCopyId, contentRevision: revision.contentRevision, include: ['rules', 'components'] })) };
  }
  if (detail === 'files') {
    const start = offset(input.cursor), limit = input.limit ?? 50;
    const files = input.paths ? revision.files.filter((file) => input.paths?.includes(file.path)) : revision.files;
    const selected = files.slice(start, start + limit);
    const contents = input.paths ? await Promise.all(selected.map((file) => workspace.readFile(input.workingCopyId, file.path, revision.contentRevision))) : selected;
    return { ...base, files: contents, total: files.length, ...(start + limit < files.length ? { nextCursor: Buffer.from(`context:${start + limit}`).toString('base64url') } : {}) };
  }
  return { ...await topologyPage(workspace, input, revision.contentRevision, topologyStart, false, design), warnings: base.warnings };
}
