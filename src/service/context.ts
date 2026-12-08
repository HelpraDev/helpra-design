import { isEmptySketch } from '../project/artboard-source.js';
import type { Artboard } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { referenceArtboards } from '../project/artboard-operations.js';
import { projectComponentDirs } from '../project/project-component-dirs.js';
import { encodeTopologyCursor, topologyContinuation } from './context-cursor.js';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { OperationInput, ContextResult } from '../contracts/operations.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { DesignService } from '../system/index.js';
import { readSnapshotTopology, readSnapshotTopologyPage } from '../project/snapshot-topology.js';
import { boundedTopologyEntries, jsonByteBound, TOPOLOGY_PAGE_BYTES } from './topology-page-budget.js';
import { boundedTopologyReader } from '../project/descriptor-read-budget.js';
import { SNAPSHOT_LEASE_MS } from '../project/snapshot-retention.js';
import { overlayApprovals } from '../project/approval-state.js';
import { workspaceApprovals } from '../project/workflow/projection.js';
import { countTopologyApprovals } from '../project/artboard-approvals.js';
import { pinnedContext } from './context-pinned.js';
import type { RendererService } from '../contracts/render.js';
import type { PublicationMetadata } from '../contracts/publication.types.js';
import { topologyWarning } from '../contracts/topology-warnings.js';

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


async function topologyPage(workspace: WorkspaceService, input: OperationInput<'design_get_context'>, revision: string, start: number,
  requireSaved: boolean, design: DesignService, published = false, projectDiagnostics?: Diagnostic[], editorPage = false,
  signal?: AbortSignal): Promise<ContextResult> {
  signal?.throwIfAborted();
  const registered = workspace.findWorkingCopy
    ? workspace.findWorkingCopy(input.workingCopyId)
    : (await workspace.listWorkingCopies()).find((entry) => entry.workingCopyId === input.workingCopyId);
  if (!registered) throw new DesignError('project_not_registered', 'Open this working copy before reading topology');
  const reader = boundedTopologyReader(await workspace.openSnapshot(input.workingCopyId, revision, {
    requireSaved, readOnly: !requireSaved, liveConflicts: !requireSaved, ...(signal ? { signal } : {}),
  }));
  signal?.throwIfAborted();
  if (!published && !requireSaved) workspace.scheduleCheckpointMaintenance?.(input.workingCopyId, revision, !reader.record.available);
  const continuation = topologyContinuation(input.cursor);
  if (continuation && continuation.visibilityVersion !== reader.visibilityVersion) throw new DesignError('visibility_conflict', 'Project visibility changed. Start a new topology query.');
  const compact = input.topologyView === 'compact';
  const windowed = compact || editorPage;
  const limit = input.limit ?? 50;
  const page = windowed ? await readSnapshotTopologyPage(reader, start, limit, signal) : await readSnapshotTopology(reader);
  signal?.throwIfAborted();
  const { manifest } = page;
  const review = published ? undefined : (await workspaceApprovals(workspace, input.workingCopyId, registered.rootPath)).state;
  const topology = review ? overlayApprovals(page.topology, review) : page.topology;
  if (manifest.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved manifest differs from the registered project');
  const entries = [
    ...topology.canvases.map((item) => ({ kind: 'canvases' as const, item })),
    ...topology.pages.map((item) => ({ kind: 'pages' as const, item })),
    ...topology.artboards.map((item) => ({ kind: 'artboards' as const, item })),
  ];
  const total = 'total' in page && typeof page.total === 'number' ? page.total : entries.length;
  if ((continuation || editorPage) && start >= total) throw new DesignError('invalid_input', 'Topology cursor offset is outside this topology.');
  const coverage = { ...reader.record.coverage, warnings: [...reader.record.coverage.warnings] };
  const warnings = projectDiagnostics ? [...projectDiagnostics] : coverage.warnings;
  const guide = await design.getGuideIdentity();
  const navigationBoard = input.navigationArtboardId ? topology.artboards.find(({ value }) => value.id === input.navigationArtboardId)?.value : undefined;
  const navigationPage = navigationBoard && topology.pages.find(({ value }) => value.id === navigationBoard.pageId)?.value;
  const navigationSelection = navigationBoard && navigationPage ? { artboardId: navigationBoard.id, pageId: navigationPage.id, canvasId: navigationPage.canvasId } : undefined;

  const expiresAt = Date.now() + SNAPSHOT_LEASE_MS;
  const addWarning = (warning: Diagnostic) => {
    coverage.warnings.push(warning);
    if (warnings !== coverage.warnings) warnings.push(warning);
  };
  let metadataOmitted = false;
  const omitDetails = () => {
    if (metadataOmitted) return;
    metadataOmitted = true;
    addWarning(topologyWarning('topology_metadata_omitted'));
  };
  const metadata = {
    guide, projectId: registered.projectId, workingCopyId: registered.workingCopyId, contentRevision: reader.record.contentRevision,
    ...(review ? { reviewSequence: review.sequence } : {}),
    manifest: editorPage ? { ...manifest, extensions: undefined } : manifest,
    ...(navigationSelection ? { navigationSelection } : {}), ...(compact ? { topologyView: 'compact' as const } : {}), coverage,
    warnings, skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' },
    ...(!compact ? { approvalCounts: countTopologyApprovals(topology) } : {}), total,
  };
  if (jsonByteBound(metadata, TOPOLOGY_PAGE_BYTES / 2) > TOPOLOGY_PAGE_BYTES / 2) {
    metadata.manifest = { ...manifest, extensions: undefined };
    if (jsonByteBound(metadata, TOPOLOGY_PAGE_BYTES / 2) > TOPOLOGY_PAGE_BYTES / 2) {
      metadata.manifest = { ...metadata.manifest, canvases: [], sourceRoots: [], assetRoots: [], componentDirs: undefined,
        defaultComponentDir: undefined, name: manifest.name.slice(0, 256) };
      warnings.splice(0, warnings.length);
      coverage.warnings.splice(0, coverage.warnings.length);
    }
    omitDetails();
  }
  const weight = (entry: (typeof entries)[number]) =>
    entry.kind === 'artboards' ? [entry, sketchArtboards(reader, [entry.item])] : entry;
  const selected = boundedTopologyEntries(metadata, windowed ? entries : entries.slice(start, start + limit), weight, (entry, fits) => {
    omitDetails();
    switch (entry.kind) {
      case 'canvases': {
        const value = { ...entry.item.value, extensions: undefined };
        const header = { ...entry, item: { ...entry.item, value } };
        if (fits(header)) return header;
        return { ...header, item: { ...entry.item, value: { ...value, name: value.name.slice(0, 256), pagePaths: value.pagePaths.slice(0, 1) } } };
      }
      case 'pages': {
        const value = { ...entry.item.value, extensions: undefined };
        const header = { ...entry, item: { ...entry.item, value } };
        if (fits(header)) return header;
        if (value.annotations?.length) addWarning(topologyWarning('topology_annotations_omitted', value.id));
        value.annotations = undefined;
        if (fits(header)) return header;
        return { ...header, item: { ...entry.item, value: { ...value, name: value.name.slice(0, 256), route: undefined, artboardPaths: [] } } };
      }
      case 'artboards': {
        const value = { ...entry.item.value, extensions: undefined };
        const header = { ...entry, item: { ...entry.item, value } };
        if (fits(header)) return header;
        return { ...header, item: { ...entry.item, value: { ...value, name: value.name.slice(0, 256),
          transitions: undefined, entrypoint: { ...value.entrypoint, exportName: value.entrypoint.exportName?.slice(0, 256) } } } };
      }
    }
  });
  const next = start + selected.length;
  signal?.throwIfAborted();
  const hasMore = next < total;
  const canContinue = hasMore && !editorPage && (published || reader.record.available &&
    Boolean(await workspace.leaseSnapshots?.(registered.workingCopyId, [revision], expiresAt, signal)));
  if (hasMore && !canContinue && !editorPage) {
    coverage.complete = false;
    addWarning(topologyWarning('checkpoint_unavailable'));
  }
  const artboards = selected.filter(entry => entry.kind === 'artboards').map(entry => entry.item);
  return {
    ...metadata, sketchArtboards: sketchArtboards(reader, artboards),
    topology: {
      canvases: selected.filter(entry => entry.kind === 'canvases').map(entry => entry.item),
      pages: selected.filter(entry => entry.kind === 'pages').map(entry => entry.item),
      artboards,
    },
    ...(hasMore && !canContinue ? { topologyIncomplete: true as const } : {}),
    ...(canContinue ? { nextCursor: encodeTopologyCursor({
      operation: 'design_get_context', detail: 'topology', workingCopyId: registered.workingCopyId, contentRevision: revision,
      offset: next, visibilityVersion: reader.visibilityVersion, ...(compact ? { view: 'compact' as const } : {}),
      ...(!published ? { expiresAt } : {}),
    }) } : {}),
  };
}

export async function getContext(workspace: WorkspaceService, design: DesignService, input: OperationInput<'design_get_context'>,
  renderer?: RendererService, publication?: PublicationMetadata, editorTopologyOffset?: number, signal?: AbortSignal): Promise<ContextResult> {
  signal?.throwIfAborted();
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
    if (continuation.expiresAt && continuation.expiresAt <= Date.now()) throw new DesignError('snapshot_unavailable', 'Topology cursor expired');
    return topologyPage(workspace, input, continuation.contentRevision, continuation.offset, true, design, Boolean(publication), undefined, false, signal);
  }
  if (detail === 'topology' && input.cursor) throw new DesignError('invalid_input', 'Invalid topology cursor');
  if (detail === 'topology' && (input.contentRevision || publication)) {
    const currentRevision = publication?.contentRevision ?? (await workspace.revision(input.workingCopyId, undefined, signal, input.contentRevision)).contentRevision;
    if (input.contentRevision && input.contentRevision !== currentRevision) throw new DesignError('source_conflict', 'Topology revision changed', { retryable: true, currentRevision });
    return topologyPage(workspace, input, currentRevision, editorTopologyOffset ?? 0, Boolean(publication), design, Boolean(publication),
      undefined, editorTopologyOffset !== undefined, signal);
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
  const { project, revision } = await (detail === 'topology'
    ? workspace.getProjectRevision(input.workingCopyId, true, signal, true) : workspace.getProjectRevision(input.workingCopyId));
  if (detail === 'topology') return topologyPage(workspace, input, revision.contentRevision, 0, false, design,
    false, workspace.workflowView?.() ? undefined : project.diagnostics, false, signal);
  const guide = await design.getGuideIdentity();
  const workflow = workspace.workflowView?.();
  const reader = workflow || detail !== 'files' ? await workspace.openSnapshot(input.workingCopyId, revision.contentRevision, { readOnly: true }) : undefined;
  const snapshotTopology = reader && (workflow || detail === 'summary' || detail === 'system')
    ? await readSnapshotTopology(reader) : undefined;
  const manifest = workflow && snapshotTopology ? snapshotTopology.manifest : project.manifest;
  const base = { guide, projectId: project.projectId, workingCopyId: project.workingCopyId, contentRevision: revision.contentRevision, manifest,
    coverage: { ...(reader?.record.coverage ?? revision.coverage), warnings: [...(reader?.record.coverage.warnings ?? revision.coverage.warnings)] },
    warnings: workflow && reader ? [...reader.record.coverage.warnings] : project.diagnostics,
    skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' } };
  if (reader && snapshotTopology && (detail === 'summary' || detail === 'system')) {
    const { topology } = snapshotTopology;
    const metadata = { sketchArtboards: sketchArtboards(reader, topology.artboards), referenceArtboards: referenceArtboards(topology.artboards), ...(await projectComponentDirs(reader, manifest, 100, workspace,
      { workingCopyId: input.workingCopyId, contentRevision: input.contentRevision })) };
    if (detail === 'summary') return { ...base, ...metadata, fileCount: reader.record.files.length };
    return { ...base, ...metadata, ...(await design.getContext({ workingCopyId: input.workingCopyId, contentRevision: revision.contentRevision, include: ['rules', 'components'] })) };
  }
  const start = offset(input.cursor), limit = input.limit ?? 50;
  const all = reader?.record.files ?? revision.files;
  const files = input.paths ? all.filter(file => input.paths?.includes(file.path)) : all;
  const selected = files.slice(start, start + limit);
  const contents = input.paths ? await Promise.all(selected.map(file => reader?.readFile(file.path) ?? workspace.readFile(input.workingCopyId, file.path, revision.contentRevision))) : selected;
  return { ...base, files: contents, total: files.length, ...(start + limit < files.length ? { nextCursor: Buffer.from(`context:${start + limit}`).toString('base64url') } : {}) };
}
