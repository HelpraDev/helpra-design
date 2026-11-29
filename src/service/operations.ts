import { getAuthoringBrief } from '../brief/authoring-brief.js';
import { commitDesignPaths } from '../project/git-commit.js';
import { extractHtmlComponent } from '../project/extract-html-component.js';
import { createDesignSystem } from '../project/design-system-seed.js';
import { manageDesignSystemThemes } from '../project/design-system-theme-edits.js';
import { deleteDesignSystemDoc, getDesignSystemDoc, listDesignSystemDocs, upsertDesignSystemDoc } from '../project/design-system-documents.js';
import { deleteDesignSystemComponent, upsertDesignSystemComponent } from '../project/design-system-components.js';
import { applyDesignSystemFiles, archiveDesignSystem, purgeDesignSystem, validateDesignSystem } from '../project/design-system-lifecycle.js';
import { screenshotDesignSystem } from '../render/design-system-screenshot.js';
import type { ReviewResourceLinks } from './review-resource-links.js';
import { createArtboard, duplicateArtboard, referenceArtboards, setArtboardReference } from '../project/artboard-operations.js';
import { ManagedProjects } from '../project/managed-projects.js';
import { ProjectAssets } from '../project/assets.js';
import { createImporter } from '../project/imports.js';
import { manageProjectComponentDirs, projectComponentDirs } from '../project/project-component-dirs.js';
import { applyProjectFiles, layoutPage, patchFiles } from '../project/project-files.js';
import { mutateTopologyBatch } from '../project/topology.js';
import { readDescriptor, readSnapshotTopology } from '../project/snapshot-topology.js';
import { approvalImages, approvalImageIds, captureOverlay, openSketchThreadCounts } from './review-payloads.js';
import { randomBytes } from 'node:crypto';
import { getProjectBrief } from '../brief/project-brief.js';
import { findElements } from '../search/find-elements.js';
import type { PublicationPublisher } from '../publication/publish.js';
import { browseStandaloneDesignSystem, browseSystem } from '../system/browser.js';
import type { SystemArtifacts } from '../render/system-artifacts.js';
import { z } from 'zod';
import { manifestSchema } from '../contracts/project.js';
import { DesignError, type OperationResult } from '../contracts/common.js';
import { operationSchemas, type OperationActor, type OperationDispatcher, type OperationInput, type OperationName, type OperationOutput } from '../contracts/operations.js';
import { guideView } from '../guide/views.js';
import type { ProjectWorkspace } from '../project/index.js';
import type { RendererService } from '../contracts/render.js';
import type { ReviewService } from '../contracts/review.js';
import type { DesignService } from '../system/index.js';
import { getContext } from './context.js';
import { inputFailure } from '../contracts/input-errors.js';
import { createMcpArtboardReview } from './mcp-artboard-review.js';
import { failure, portable } from './results.js';
import { originalUnavailable } from '../review/original-captures.js';
import { captureComment, handoff, validate } from './usecases.js';
import { inspectCommentBoard } from './comment-inspection.js';
import { inspect } from './inspect.js';
import { getCommentEvidence } from './comment-evidence.js';
import type { ServiceMode } from '../contracts/service.types.js';
import type { PublicationStore } from '../publication/store.js';
import { operationAllowed } from './operation-policy.js';
import { queryGraph } from '../graph/query.js';
import { WorkBudget } from './work-budget.js';
import { externalResult } from './remote-results.js';
import { listAnnotations, mutateAnnotation } from '../project/annotations.js';
import { listArtboardApprovals, setArtboardApproval } from '../project/artboard-approvals.js';
import { listScreenTransitions, setScreenTransitions } from '../project/screen-transitions.js';
import { setDesignSystemTokens } from '../project/design-system-tokens.js';
import type { SourceExportManager } from '../source-export/manager.js';
import type { SourceExportTickets } from '../source-export/tickets.js';
import type { SourceExportDownloads } from '../source-export/downloads.js';
import { sourceExportResult } from '../source-export/result.js';
import { legacyExportIdSchema } from '../contracts/source-export.schemas.js';

export interface OperationServices { workspace: ProjectWorkspace; design: DesignService; review: ReviewService; renderer: RendererService & { warmBuildWorker?(): void }; mode?: ServiceMode; publication?: PublicationStore; publisher?: PublicationPublisher; systemArtifacts?: SystemArtifacts; previewOrigin?: () => string; budget?: WorkBudget; searchCursorKey?: Uint8Array; reviewResourceLinks?: ReviewResourceLinks; sourceExport?: { manager?: SourceExportManager; downloads: SourceExportDownloads; tickets: SourceExportTickets; origin: () => string } }
type ParsedInput<N extends OperationName> = z.output<(typeof operationSchemas)[N]>;
export type OperationHandlers = { [N in OperationName]: (input: ParsedInput<N>, actor: OperationActor) => Promise<OperationOutput<N>> };
const reviewImageResults = new Set<OperationName>([
  'design_list_comments', 'design_get_comment_evidence', 'design_create_comment', 'design_reply_comment',
  'design_set_comment_status', 'design_mark_addressed', 'design_prepare_handoff',
  'design_list_artboard_approvals', 'design_set_artboard_approval', 'design_upload_review_attachment',
]);
const expensive = new Set<OperationName>(['design_validate', 'design_get_system_catalog', 'design_get_project_brief', 'design_find_elements', 'design_list_comments', 'design_prepare_handoff', 'design_render', 'design_inspect', 'design_screenshot_artboard', 'design_screenshot_region', 'design_screenshot_comment', 'design_export', 'design_list_assets']);

export function createOperations({ workspace, design, review, renderer, mode = 'local', publication, publisher, systemArtifacts, previewOrigin, budget = new WorkBudget(), searchCursorKey = randomBytes(32), reviewResourceLinks, sourceExport }: OperationServices): OperationDispatcher {
  const pendingRenders = new Map<string, Promise<unknown>>();
  const managedProjects = new ManagedProjects(workspace);
  const assets = new ProjectAssets(workspace);
  const importer = createImporter(workspace, id => assets.stagedArchive(id));
  const referencePreviews = new Map<string, string>();
  const runWithReview = createMcpArtboardReview(workspace);
  const handlers: OperationHandlers = {
    design_create_design_system: input => createDesignSystem(workspace, input),
    design_manage_design_system_themes: input => manageDesignSystemThemes(workspace, input),
    design_list_ds_docs: input => listDesignSystemDocs(workspace, input.systemId),
    design_get_ds_doc: input => getDesignSystemDoc(workspace, input),
    design_upsert_ds_doc: input => upsertDesignSystemDoc(workspace, input),
    design_delete_ds_doc: input => deleteDesignSystemDoc(workspace, input),
    design_upsert_design_system_component: input => upsertDesignSystemComponent(workspace, input),
    design_delete_design_system_component: input => deleteDesignSystemComponent(workspace, input),
    design_apply_design_system_files: input => applyDesignSystemFiles(workspace, input),
    design_validate_design_system: input => validateDesignSystem(workspace, input.systemId),
    design_screenshot_design_system: input => budget.run(() => screenshotDesignSystem(workspace, input)),
    design_archive_design_system: input => archiveDesignSystem(workspace, input),
    design_purge_design_system: input => purgeDesignSystem(workspace, input),
    design_list_projects: async (_, actor) => {
      const metadata = publication ? await publication.metadata() : [];
      return {
        projects: await Promise.all((await workspace.listWorkingCopies(actor.uiSession)).map(async entry => {
          const publishedRevision = metadata.find(item => item.projectId === entry.projectId)?.contentRevision;
          if (mode === 'server') {
            const manifest = await workspace.readManifest(entry.workingCopyId, publishedRevision);
            const summary = publication && publishedRevision
              ? await publication.catalogSummary(entry.workingCopyId, publishedRevision)
              : undefined;
            return {
              ...entry,
              name: manifest.name,
              ...(manifest.description ? { description: manifest.description } : {}),
              ...(manifest.designSystemRef ? { designSystemRef: manifest.designSystemRef } : {}),
              ...(manifest.componentDirs ? { componentDirs: manifest.componentDirs } : {}),
              ...(summary ? { pendingApprovalCount: summary.pendingApprovalCount, canvases: summary.canvases } : {}),
            };
          }
          const summary = await workspace.summarizeProjectCatalog(entry.workingCopyId, publishedRevision);
          return {
            ...entry,
            name: summary.manifest.name,
            ...(summary.manifest.description ? { description: summary.manifest.description } : {}),
            ...(summary.manifest.designSystemRef ? { designSystemRef: summary.manifest.designSystemRef } : {}),
            ...(summary.manifest.componentDirs ? { componentDirs: summary.manifest.componentDirs } : {}),
            pendingApprovalCount: summary.pendingApprovalCount,
            canvases: summary.canvases,
          };
        })),
      };
    },
    design_publish_changes: async input => {
      if (!publisher || !publication) throw new DesignError('service_unavailable', 'Publication is not configured');
      const job = await publisher.request(input);
      return { job, currentPublication: await publication.metadata() };
    },
    design_get_publication_status: async input => {
      if (!publisher) throw new DesignError('service_unavailable', 'Publication status is not configured');
      return publisher.status(input.operationId);
    },
    design_prepare_source_export: async input => {
      if (!sourceExport?.manager) throw new DesignError('export_not_configured', 'Source export is not configured');
      return sourceExportResult(await sourceExport.manager.prepare(input), sourceExport.tickets, sourceExport.origin());
    },
    design_get_source_export: async input => {
      if (!sourceExport) throw new DesignError('service_unavailable', 'Source export is not configured');
      if (legacyExportIdSchema.safeParse(input.exportId).success) {
        const legacy = await sourceExport.downloads.registerLegacy(input.workingCopyId, input.exportId);
        return { kind: 'legacy', state: 'ready', exportId: input.exportId, workingCopyId: input.workingCopyId, contentRevision: legacy.contentRevision, size: legacy.size, sha256: legacy.sha256, expiresAt: legacy.expiresAt, download: sourceExport.tickets.issue(sourceExport.origin(), legacy.ticketId, legacy.sha256, Date.now(), Date.parse(legacy.expiresAt)) };
      }
      if (!sourceExport.manager) throw new DesignError('service_unavailable', 'Source export is not configured');
      return sourceExportResult(await sourceExport.manager.get(input.workingCopyId, input.exportId), sourceExport.tickets, sourceExport.origin());
    },
    design_get_guide: async input => guideView(await design.getGuide(), input),
    design_open_project: async (input) => {
      const project = await workspace.openProject(input);
      renderer.warmBuildWorker?.();
      return project;
    },
    design_ensure_project_canvas: input => workspace.ensureEditableTopology(input.workingCopyId),
    design_create_project: input => managedProjects.create(input),
    design_clone_project: (input, actor) => {
      if ('destination' in input) {
        if (actor.kind !== 'human' || !actor.trustedLocal) throw new DesignError('forbidden', 'Host destinations require a trusted local owner');
        return workspace.cloneProject(input);
      }
      return managedProjects.clone(input);
    },
    design_archive_project: input => managedProjects.archive(input, () => review.acquireMutationLease(input.workingCopyId)),
    design_restore_archived_project: input => managedProjects.restore(input),
    design_purge_project: input => managedProjects.purge(input.trashId),
    design_list_project_component_dirs: async input => {
      const pinned = publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined;
      const reader = await workspace.openSnapshot(input.workingCopyId, input.contentRevision ?? pinned, { readOnly: true, requireSaved: !!pinned });
      const manifest = await readDescriptor(reader, 'design.manifest.json', manifestSchema);
      return projectComponentDirs(reader, manifest);
    },
    design_manage_project_component_dirs: input => manageProjectComponentDirs(workspace, input),
    design_edit_project_metadata: async input => (await workspace.updateMetadata(input)).metadata,
    design_update_project: (input) => workspace.updateProject(input),
    design_rename_canvas: input => workspace.renameCanvas(input),
    design_remove_project: (input) => workspace.removeProject(input.workingCopyId),
    design_list_recents: async (input) => ({ items: await workspace.listRecents(input.limit) }),
    design_touch_recent: async (input) => ({ item: await workspace.touchRecent(input) }),
    design_list_design_systems: async () => ({ systems: await workspace.listDesignSystems() }),
    design_register_design_system: (input) => workspace.registerDesignSystem(input),
    design_clone_design_system: (input) => workspace.cloneDesignSystem(input),
    design_update_design_system: (input) => workspace.updateDesignSystem(input),
    design_remove_design_system: (input) => workspace.removeDesignSystem(input.systemId),
    design_browse_design_system: async (input) => {
      if (!systemArtifacts || !previewOrigin) throw new DesignError('service_unavailable', 'System browser is unavailable');
      return browseStandaloneDesignSystem(workspace, systemArtifacts, input, previewOrigin());
    },
    design_set_design_system_tokens: async (input) => {
      const result = await setDesignSystemTokens(workspace, input);
      if (result.previousRevision !== result.contentRevision) {
        await systemArtifacts?.invalidateDigest(result.previousRevision);
      }
      return result;
    },
    design_set_project_design_system: (input) => workspace.setProjectDesignSystem(input),
    design_query_graph: async input => {
      const result = await queryGraph(workspace, input, publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined, publication ? (workingCopyId, revision) => publication.graphQueryNodes(workingCopyId, revision) : undefined);
      if (result.items.some(item => item.type === 'node' && item.node.artboard?.isEmptySketch)) {
        const counts = await openSketchThreadCounts(review, input.workingCopyId);
        for (const item of result.items) if (item.type === 'node' && item.node.artboard?.isEmptySketch) {
          item.node.artboard.openSketchThreadCount = counts.get(item.node.id) ?? 0;
        }
      }
      return result;
    },
    design_get_context: async input => {
      if (input.detail === 'topology') renderer.warmBuildWorker?.();
      const result = await getContext(workspace, design, input, renderer, publication && (input.detail === 'implementation' || input.detail === 'topology' || ((!input.detail || input.detail === 'summary') && !input.cursor) || input.read) ? (await publication.metadata(input.workingCopyId))[0] : undefined);
      if (result.sketchArtboards?.length) {
        const counts = await openSketchThreadCounts(review, input.workingCopyId);
        for (const board of result.sketchArtboards) board.openSketchThreadCount = counts.get(board.artboardId) ?? 0;
      }
      if (!publication || input.topologyView !== 'compact' || !input.navigationArtboardId || result.navigationSelection) return result;
      const navigationSelection = await publication.navigationSelection(input.workingCopyId, input.navigationArtboardId, result.contentRevision);
      return { ...result, ...(navigationSelection ? { navigationSelection } : {}) };
    },
    design_get_system: async (input) => {
      if (!input.browser) {
        const result = await design.getSystem(input.workingCopyId, input.contentRevision, input.detail);
        const reader = await workspace.openSnapshot(input.workingCopyId, result.contentRevision, { readOnly: true });
        const { topology } = await readSnapshotTopology(reader);
        return { ...result, referenceArtboards: referenceArtboards(topology.artboards) };
      }
      if (input.detail) throw new DesignError('invalid_input', 'detail cannot be combined with browser');
      if (!systemArtifacts || !previewOrigin) throw new DesignError('service_unavailable', 'System browser is unavailable');
      const revision = input.contentRevision ?? (publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined);
      return browseSystem(workspace, systemArtifacts, { ...input, browser: input.browser, contentRevision: revision }, previewOrigin());
    },
    design_get_system_catalog: async input => {
      const revision = input.contentRevision ?? (publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined);
      if (input.view === 'summary') {
        const { system, components, tokenSummary, contentRevision, coverage } = await design.getSystem(input.workingCopyId, revision, 'metadata');
        return { view: 'summary', system: { id: system.id, name: system.name }, componentCount: components.length,
          ruleCount: Object.keys(system.rules).length, tokenSummary, contentRevision,
          coverage: { ...coverage, warnings: coverage.warnings.slice(0, 3) } };
      }
      if (!systemArtifacts || !previewOrigin) throw new DesignError('service_unavailable', 'System browser is unavailable');
      return browseSystem(workspace, systemArtifacts, { workingCopyId: input.workingCopyId, contentRevision: revision, browser: { kind: 'catalog' } }, previewOrigin());
    },
    design_get_project_brief: async input => {
      const published = publication && (await publication.metadata(input.workingCopyId))[0]?.contentRevision;
      if (mode === 'server' && !published) throw new DesignError('publication_invalid', 'Verified publication is unavailable');
      if (input.view === 'authoring') return getAuthoringBrief(workspace, renderer, input, input.contentRevision ?? published);
      return getProjectBrief(workspace, input, input.contentRevision ?? published,
        (artboardId, revision) => referencePreviews.get(JSON.stringify([input.workingCopyId, artboardId, revision])));
    },
    design_find_elements: async input => findElements(workspace, input, searchCursorKey, publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined),
    design_find_usages: (input) => design.findUsages(input),
    design_inspect: (input) => inspect(design, renderer, input, async render => {
      const { workingCopyId, artboardId, contentRevision } = render;
      const location = publication ? await publication.selectionLocation(workingCopyId, artboardId, contentRevision) : workspace.selectionLocation(workingCopyId, artboardId, contentRevision);
      return inspectCommentBoard(workspace, render, location);
    }),
    design_apply_changes: input => applyProjectFiles(workspace, input),
    design_extract_html_component: input => extractHtmlComponent(workspace, input),
    design_git_commit: input => commitDesignPaths(workspace, input),
    design_patch_files: input => patchFiles(workspace, input),
    design_batch_topology: (input, actor) => mutateTopologyBatch(workspace, input, actor.kind === 'agent' ? async ids => {
      await assertNoDeletedThreads(review, input.workingCopyId, ids);
    } : undefined),
    design_layout_page: input => layoutPage(workspace, input),
    design_create_artboard: async (input, actor) => {
      if (actor.kind === 'human' && input.mode === 'empty_sketch' && input.composition === undefined && !input.cloneFromArtboardId) {
        const result = await workspace.applyCanvasEdit({ kind: 'create', input });
        if (result?.artboardPatch) return { ...result, artboardId: result.artboardPatch.artboardId };
      }
      return createArtboard(workspace, input);
    },
    design_delete_artboard: async input => {
      const result = await workspace.applyCanvasEdit({ kind: 'delete', input });
      if (!result) throw new DesignError('service_unavailable', 'Artboard deletion returned no receipt');
      return result;
    },
    design_restore_artboard: async input => {
      const result = await workspace.applyCanvasEdit({ kind: 'restore', input });
      if (!result) throw new DesignError('service_unavailable', 'Artboard restoration returned no receipt');
      return result;
    },
    design_duplicate_artboard: input => duplicateArtboard(workspace, input),
    design_set_artboard_reference: (input, actor) => setArtboardReference(workspace, input, actor.kind),
    design_upload_asset: input => assets.upload(input),
    design_list_assets: async input => {
      if (!publication) return assets.list(input);
      if (input.target.kind !== 'project') throw new DesignError('forbidden', 'Published asset inventory requires a published project');
      return assets.list({ ...input, contentRevision: input.contentRevision ?? (await publication.metadata(input.target.workingCopyId))[0]?.contentRevision });
    },
    design_delete_asset: input => assets.delete(input),
    design_upload_review_attachment: input => {
      if (!review.uploadReviewImage) throw new DesignError('service_unavailable', 'Review images are unavailable');
      return review.uploadReviewImage(input);
    },
    design_validate: (input) => validate(design, renderer, review, input),
    design_mutate_topology: async (input, actor) => {
      const checkAgentDelete =
        actor.kind !== 'human' &&
        input.kind === 'delete' &&
        (input.entity === 'page' || input.entity === 'canvas') &&
        Boolean(input.id)
          ? (deletedArtboardIds: readonly string[]) => assertNoDeletedThreads(review, input.workingCopyId, deletedArtboardIds)
          : undefined;
      const result = await workspace.mutateTopology(input, checkAgentDelete);
      if (actor.kind === 'human' && input.kind === 'delete' && (input.entity === 'page' || input.entity === 'canvas')) {
        const { readSnapshotTopology } = await import('../project/snapshot-topology.js');
        const beforeReader = await workspace.openSnapshot(input.workingCopyId, result.beforeSnapshot);
        const afterReader = await workspace.openSnapshot(input.workingCopyId, result.afterSnapshot);
        const [beforeTopo, afterTopo] = await Promise.all([
          readSnapshotTopology(beforeReader),
          readSnapshotTopology(afterReader),
        ]);
        const remaining = new Set(afterTopo.topology.artboards.map((a) => a.value.id));
        const deletedArtboardIds = beforeTopo.topology.artboards
          .map((a) => a.value.id)
          .filter((id) => !remaining.has(id));
        if (deletedArtboardIds.length) {
          await review.purgeArtboardThreads(input.workingCopyId, deletedArtboardIds, actor.kind);
        }
      }
      return result;
    },
    design_list_annotations: (input) => listAnnotations(workspace, input),
    design_mutate_annotation: (input) => mutateAnnotation(workspace, input),
    design_list_artboard_approvals: async input => {
      const result = await listArtboardApprovals(workspace, input, publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined);
      return { ...result, artboards: await approvalImages(review, input.workingCopyId, result.artboards) };
    },
    design_set_artboard_approval: async (input, actor) => {
      const result = await setArtboardApproval(workspace, await approvalImageIds(review, input), actor);
      return { ...result, updated: await approvalImages(review, input.workingCopyId, result.updated) };
    },
    design_set_artboard_appearance: (input, actor) => workspace.applyArtboardAppearance(input, actor.kind),
    design_list_screen_transitions: async (input) => listScreenTransitions(
      workspace,
      input,
      publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined,
    ),
    design_set_screen_transitions: (input, actor) => setScreenTransitions(workspace, input, actor),
    design_list_comments: async (input) => {
      const list = await review.listComments(input);
      const attachments = [...new Map(list.threads.flatMap(({ thread }) =>
        thread.messages.flatMap(message => message.attachments ?? [])).map(image => [image.id, image])).values()];
      if (attachments.length) list.attachments = attachments;
      if (input.waitForOriginals === false) return list;
      for (const item of list.threads) {
        if (item.thread.originalCapturePending) {
          try { item.thread = await review.ensureOriginal(input.workingCopyId, item.thread); }
          catch (error) {
            if (!originalUnavailable(error)) throw error;
            list.warnings.push({ code: 'original_capture_unavailable', severity: 'warning', targetId: item.thread.id, message: 'The requested original is unavailable; it can be retried.' });
          }
        }
      }
      return list;
    },
    design_get_comment_evidence: (input) => getCommentEvidence(workspace, design, review, input),
    design_create_comment: (input, actor) => review.createThread(input, actor.kind),
    design_reply_comment: (input, actor) => review.replyThread(input, actor.kind),
    design_set_comment_status: (input, actor) => review.setThreadStatus(input, actor.kind),
    design_delete_comment: (input, actor) => review.deleteThread(input, actor.kind),
    design_mark_addressed: (input, actor) => review.markAddressed(input, actor.kind),
    design_prepare_handoff: (input) => handoff(workspace, design, review, input),
    design_render: (input) => renderer.render(input),
    design_screenshot_artboard: async input => {
      const overlay = await captureOverlay(review, input.workingCopyId, input.artboardId, input.includePencilOverlay, input.includeCommentPins);
      const capture = await renderer.captureArtboard(input, overlay);
      if (!overlay && !input.annotations && !input.interactions) {
        const key = JSON.stringify([input.workingCopyId, input.artboardId, capture.contentRevision]);
        referencePreviews.set(key, `helpra-design://resources/${capture.resource.id}`);
        if (referencePreviews.size > 256) referencePreviews.delete(referencePreviews.keys().next().value ?? '');
      }
      return capture;
    },
    design_screenshot_region: (input) => renderer.captureRegion(input),
    design_screenshot_comment: (input) => captureComment(review, renderer, input),
    design_export: async input => {
      if (input.format !== 'source') return renderer.exportProject(input);
      const release = await review.acquireMutationLease(input.workingCopyId, { checkDeadline() {} });
      try { return await renderer.exportProject(input); } finally { await release(); }
    },
    design_import: (input, actor) => importer.importProject(input, actor.kind === 'human' && actor.trustedLocal),
    design_restore_snapshot: (input) => workspace.restore(input),
    design_save_ui_state: (input, actor) => {
      if (mode === 'remote' && !actor.uiSession) throw new DesignError('invalid_input', 'A browser session is required to save remote UI state');
      return workspace.saveUiState(input, actor.uiSession);
    },
  };
  async function invoke<N extends OperationName>(name: N, value: unknown, actor: OperationActor): Promise<unknown> {
    if (!operationAllowed(name, actor, mode)) throw new DesignError('forbidden', 'This operation is not available for this connection.');
    const input = operationSchemas[name].parse(value) as ParsedInput<N>;
    if (publication && name !== 'design_publish_changes' && name !== 'design_get_publication_status') await publication.metadata();
    return runWithReview(name, input, actor, () => handlers[name](input, actor));
  }
  function execute<N extends OperationName>(name: N, input: OperationInput<N>, actor: OperationActor): Promise<OperationResult<OperationOutput<N>>>;
  function execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>>;
  async function execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>> {
    try {
      if (!Object.hasOwn(operationSchemas, name)) throw new DesignError('invalid_input', 'Unknown design operation.', { field: 'name', expected: 'a tool returned by tools/list' });
      const operation = name as OperationName;
      const run = async (requestInput: unknown = input) => {
        const raw = await invoke(operation, requestInput, actor);
        const value = reviewResourceLinks && reviewImageResults.has(operation) ? reviewResourceLinks.sign(raw) : raw;
        return portable(name, publication && name !== 'design_publish_changes' && name !== 'design_get_publication_status' ? await publication.decorate(name, value, requestInput) : value, actor);
      };
      const legacyExport = operation === 'design_get_source_export' && input !== null && typeof input === 'object' && 'exportId' in input && legacyExportIdSchema.safeParse(input.exportId).success;
      let data: unknown;
      if (mode === 'server' && operation === 'design_render') {
        // Validate each caller before sharing only simultaneous identical reads.
        if (!operationAllowed(operation, actor, mode)) throw new DesignError('forbidden', 'This operation is not available for this connection.');
        const request = operationSchemas.design_render.parse(input);
        await publication?.metadata();
        const registered = (await workspace.listWorkingCopies()).find(entry => entry.workingCopyId === request.workingCopyId);
        if (!registered) throw new DesignError('project_not_registered', 'Working copy is not registered');
        const key = JSON.stringify([registered.projectId, request]);
        let job = pendingRenders.get(key);
        if (!job) {
          job = budget.run(() => run(request));
          pendingRenders.set(key, job);
          const clear = () => { if (pendingRenders.get(key) === job) pendingRenders.delete(key); };
          void job.then(clear, clear);
        }
        data = await job;
      } else {
        data = mode !== 'local' && (expensive.has(operation) || legacyExport || operation === 'design_get_system' && Boolean((input as { browser?: unknown } | null)?.browser)) ? await budget.run(run) : await run();
      }
      return mode !== 'local' ? externalResult({ ok: true, data }) : { ok: true, data };
    } catch (error) {
      const schema = Object.hasOwn(operationSchemas, name) ? operationSchemas[name as OperationName] : undefined;
      const result = failure(inputFailure(error, schema) ?? error);
      return mode !== 'local' || actor.kind === 'agent' && name === 'design_browse_design_system' ? externalResult(result) : result;
    }
  }
  return {
    execute,
    listOperations(actor) {
      return (Object.keys(operationSchemas) as OperationName[]).filter((name) => (!['design_publish_changes', 'design_get_publication_status'].includes(name) || Boolean(publisher && publication)) && (mode === 'local' && !actor || operationAllowed(name, actor ?? { kind: 'agent', trustedLocal: false }, mode))).map((name) => ({ name, inputSchema: z.toJSONSchema(operationSchemas[name], { unrepresentable: 'any', io: 'input' }) }));
    },
  };
}

async function assertNoDeletedThreads(review: ReviewService, workingCopyId: string, ids: readonly string[]) {
  if (!ids.length) return;
  const targets = new Set(ids);
  let cursor: string | undefined;
  do {
    const page = await review.listComments({ workingCopyId, cursor, limit: 200, waitForOriginals: false });
    if (page.threads.some(({ thread }) => targets.has(thread.target.artboardId))) {
      throw new DesignError('forbidden', 'Agents cannot delete a page or canvas that still has comment threads');
    }
    cursor = page.nextCursor;
  } while (cursor);
}
