import { readSnapshotDesignSystemSkill } from '../project/design-system-skill.js';
import { getAuthoringBrief } from '../brief/authoring-brief.js';
import { commitDesignPaths } from '../project/git-commit.js';
import { extractHtmlComponent } from '../project/extract-html-component.js';
import { createDesignSystem } from '../project/design-system-seed.js';
import { manageDesignSystemThemes } from '../project/design-system-theme-edits.js';
import { deleteDesignSystemDoc, getDesignSystemDoc, listDesignSystemDocs, upsertDesignSystemDoc } from '../project/design-system-documents.js';
import { deleteDesignSystemComponent, upsertDesignSystemComponent } from '../project/design-system-components.js';
import { applyDesignSystemFiles, type RecordSystemUiDependency, archiveDesignSystem, purgeDesignSystem, validateDesignSystem } from '../project/design-system-lifecycle.js';
import { screenshotDesignSystem } from '../render/design-system-screenshot.js';
import type { ReviewResourceLinks } from './review-resource-links.js';
import { createArtboard, duplicateArtboard, referenceArtboards, setArtboardReference } from '../project/artboard-operations.js';
import { ManagedProjects } from '../project/managed-projects.js';
import { ProjectAssets } from '../project/assets.js';
import { createImporter } from '../project/imports.js';
import { manageProjectComponentDirs } from '../project/project-component-dirs.js';
import { applyProjectFiles, layoutPage, patchFiles } from '../project/project-files.js';
import { mutateTopologyBatch } from '../project/topology.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { approvalImages, approvalImageIds, captureOverlay, openSketchThreadCounts } from './review-payloads.js';
import { randomBytes } from 'node:crypto';
import { getProjectBrief } from '../brief/project-brief.js';
import { findElements } from '../search/find-elements.js';
import type { PublicationPublisher } from '../publication/publish.js';
import { browseStandaloneDesignSystem, browseSystem } from '../system/browser.js';
import type { SystemArtifacts } from '../render/system-artifacts.js';
import type { z } from 'zod';
import { dispatchOperations } from './operation-dispatch.js';
import { DesignError } from '../contracts/common.js';
import { operationSchemas, type OperationActor, type OperationDispatcher, type OperationName, type OperationOutput } from '../contracts/operations.js';
import { guideView } from '../guide/views.js';
import type { ProjectWorkspace } from '../project/index.js';
import type { RendererService } from '../contracts/render.js';
import type { ReviewService } from '../contracts/review.js';
import type { DesignService } from '../system/index.js';
import { getContext } from './context.js';
import { originalUnavailable } from '../review/original-captures.js';
import { captureComment, handoff, validate } from './usecases.js';
import { inspectCommentBoard } from './comment-inspection.js';
import { inspect } from './inspect.js';
import { getCommentEvidence } from './comment-evidence.js';
import type { ServiceMode } from '../contracts/service.types.js';
import type { PublicationStore } from '../publication/store.js';
import { queryGraph } from '../graph/query.js';
import { WorkBudget } from './work-budget.js';
import { listAnnotations, mutateAnnotation } from '../project/annotations.js';
import { listArtboardApprovals, setArtboardApproval } from '../project/artboard-approvals.js';
import { listScreenTransitions, setScreenTransitions } from '../project/screen-transitions.js';
import { setDesignSystemTokens } from '../project/design-system-tokens.js';
import type { SourceExportManager } from '../source-export/manager.js';
import type { SourceExportTickets } from '../source-export/tickets.js';
import type { SourceExportDownloads } from '../source-export/downloads.js';
import { sourceExportResult } from '../source-export/result.js';
import { legacyExportIdSchema } from '../contracts/source-export.schemas.js';
import { LocalWorkflow } from './local-workflow.js';
import { LocalLifecycle } from './local-lifecycle.js';
import { catalogSharedPackages, componentProjectBrief, readProjectComponentDirs } from './component-directory-operations.js';
import { readSystemSkillPage } from './system-skill-page.js';

import { assertNoDeletedThreads, openProjectWithDescription } from './operation-support.js';
import type { LocalGitHttp } from './local-git-http.js';
import { serializeGitSystemLifecycle } from './external/integrations/import-journal.js';

export interface OperationServices { workspace: ProjectWorkspace; design: DesignService; review: ReviewService; renderer: RendererService; mode?: ServiceMode; publication?: PublicationStore; publisher?: PublicationPublisher; systemArtifacts?: SystemArtifacts; previewOrigin?: () => string; budget?: WorkBudget; searchCursorKey?: Uint8Array; reviewResourceLinks?: ReviewResourceLinks; localGit?: LocalGitHttp; recordUiDependency?: RecordSystemUiDependency; sourceExport?: { manager?: SourceExportManager; downloads: SourceExportDownloads; tickets: SourceExportTickets; origin: () => string } }
type ParsedInput<N extends OperationName> = z.output<(typeof operationSchemas)[N]>;
export type OperationHandlers = { [N in OperationName]: (input: ParsedInput<N>, actor: OperationActor) => Promise<OperationOutput<N>> };
export function createOperationHandlers({ workspace, design, review, renderer, mode = 'local', publication, publisher, systemArtifacts, previewOrigin, budget = new WorkBudget(), searchCursorKey = randomBytes(32), sourceExport, localGit, recordUiDependency }: OperationServices): OperationHandlers {
  const registerSystemRoot = <T>(run: () => Promise<T>) => serializeGitSystemLifecycle(workspace.workspaceRoot, run);
  const managedProjects = new ManagedProjects(workspace);
  const assets = new ProjectAssets(workspace);
  const importer = createImporter(workspace, id => assets.stagedArchive(id));
  const referencePreviews = new Map<string, string>();
  const workflow = new LocalWorkflow(workspace, review);
  const lifecycle = new LocalLifecycle(workspace, workflow);
  const getProjectDesignSystem: OperationHandlers['design_get_design_system'] = async input => {
    if (input.detail === 'skill') return readSystemSkillPage(workspace, input);
    if (input.cursor !== undefined) throw new DesignError('invalid_input', 'A skill cursor requires detail:skill');
    const result = await design.getSystem(input.workingCopyId, input.contentRevision, input.detail);
    const reader = await workspace.openSnapshot(input.workingCopyId, result.contentRevision, { requireSaved: mode === 'server', readOnly: true });
    const { topology } = await readSnapshotTopology(reader);
    return { ...result, ...await readSnapshotDesignSystemSkill(workspace, reader, input.workingCopyId), referenceArtboards: referenceArtboards(topology.artboards) };
  };
  return {
    design_list_workflow_statuses: input => workflow.list(input),
    design_get_artboard_workflow: input => workflow.get(input),
    design_set_artboard_workflow: (input, actor) => workflow.set(input, actor),
    design_manage_workflow_statuses: (input, actor) => workflow.manage(input, actor),
    design_list_project_events: input => workflow.events(input),
    design_list_trash: input => workflow.trash(input),
    design_restore_entity: (input, actor) => lifecycle.restore(input, actor),
    design_create_design_system: (input, actor) => createDesignSystem(workspace, input, mode === 'local' && actor.kind === 'human' && actor.trustedLocal === true),
    design_manage_design_system_themes: input => manageDesignSystemThemes(workspace, input),
    design_list_ds_docs: input => listDesignSystemDocs(workspace, input.systemId),
    design_get_ds_doc: input => getDesignSystemDoc(workspace, input),
    design_upsert_ds_doc: input => upsertDesignSystemDoc(workspace, input),
    design_delete_ds_doc: input => deleteDesignSystemDoc(workspace, input),
    design_upsert_design_system_component: input => upsertDesignSystemComponent(workspace, input),
    design_delete_design_system_component: input => deleteDesignSystemComponent(workspace, input),
    design_apply_design_system_files: input => localGit ? localGit.applySystemFiles(input) : applyDesignSystemFiles(workspace, input, recordUiDependency),
    design_validate_design_system: input => validateDesignSystem(workspace, input.systemId),
    design_screenshot_design_system: input => budget.run(() => screenshotDesignSystem(workspace, input)),
    design_archive_design_system: input => localGit
      ? localGit.serializeSystemLifecycle(input.systemId, () => archiveDesignSystem(workspace, input)) : archiveDesignSystem(workspace, input),
    design_purge_design_system: input => localGit
      ? localGit.detachSystemAfter(input.systemId, () => purgeDesignSystem(workspace, input)) : purgeDesignSystem(workspace, input),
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
          const summary = await workspace.summarizeProjectCatalog(entry.workingCopyId, { revision: publishedRevision, includeMetadata: mode === 'local' });
          return {
            ...entry,
            ...(summary.updatedAt ? { updatedAt: summary.updatedAt } : {}),
            ...(summary.projectFolder ? { projectFolder: summary.projectFolder } : {}),
            name: summary.manifest.name,
            ...(summary.manifest.description ? { description: summary.manifest.description } : {}),
            ...(summary.manifest.designSystemRef ? { designSystemRef: summary.manifest.designSystemRef } : {}),
            ...(summary.manifest.componentDirs ? { componentDirs: summary.manifest.componentDirs } : {}),
            ...(mode === 'local' ? await catalogSharedPackages(workspace, summary.manifest.componentDirs, entry.workingCopyId) : {}),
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
    design_open_project: input => openProjectWithDescription(workspace, input),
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
      return (await readProjectComponentDirs(workspace, input, pinned)).directories;
    },
    design_manage_project_component_dirs: input => manageProjectComponentDirs(workspace, input),
    design_edit_project_metadata: async input => (await workspace.updateMetadata(input)).metadata,
    design_update_project: (input) => workspace.updateProject(input),
    design_rename_canvas: input => workspace.renameCanvas(input),
    design_remove_project: input => (localGit ?? workspace).removeProject(input.workingCopyId),
    design_list_recents: input => workspace.readRecentHistory(input.limit, input.workingCopyId),
    design_touch_recent: async (input) => ({ item: await workspace.touchRecent(input) }),
    design_list_design_systems: async () => ({ systems: await workspace.listDesignSystems() }),
    design_register_design_system: input => registerSystemRoot(() => workspace.registerDesignSystem(input)),
    design_clone_design_system: input => workspace.cloneDesignSystem(input, registerSystemRoot),
    design_update_design_system: input => input.rootPath === undefined ? workspace.updateDesignSystem(input) : registerSystemRoot(() => workspace.updateDesignSystem(input)),
    design_remove_design_system: input => localGit
      ? localGit.detachSystemAfter(input.systemId, () => workspace.removeDesignSystem(input.systemId)) : workspace.removeDesignSystem(input.systemId),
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
    design_get_context: async (input, actor) => {
      const result = await getContext(workspace, design, input, renderer, publication && (input.detail === 'implementation' || input.detail === 'topology' || ((!input.detail || input.detail === 'summary') && !input.cursor) || input.read) ? (await publication.metadata(input.workingCopyId))[0] : undefined, actor.editorTopologyOffset, actor.signal);
      if (result.sketchArtboards?.length) {
        const counts = await openSketchThreadCounts(review, input.workingCopyId);
        for (const board of result.sketchArtboards) board.openSketchThreadCount = counts.get(board.artboardId) ?? 0;
      }
      if (!publication || input.topologyView !== 'compact' || !input.navigationArtboardId || result.navigationSelection) return result;
      const navigationSelection = await publication.navigationSelection(input.workingCopyId, input.navigationArtboardId, result.contentRevision);
      return { ...result, ...(navigationSelection ? { navigationSelection } : {}) };
    },
    design_get_design_system: getProjectDesignSystem,
    design_get_system: async (input, actor) => {
      if (!input.browser) return getProjectDesignSystem(input, actor);
      if (input.detail || input.cursor !== undefined) throw new DesignError('invalid_input', 'detail and cursor cannot be combined with browser');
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
      const pin = input.contentRevision ?? published;
      if (input.view === 'components' && mode !== 'local' && mode !== 'external') throw new DesignError('forbidden', 'Shared package inspection is unavailable in this mode');
      if (input.view === 'components') return componentProjectBrief(workspace, input.workingCopyId, pin);
      if (input.view === 'legacy') return getProjectBrief(workspace, input, pin,
        (artboardId, revision) => referencePreviews.get(JSON.stringify([input.workingCopyId, artboardId, revision])), mode === 'local' || mode === 'external');
      let selectedRevision = pin;
      try {
        return await getAuthoringBrief(workspace, renderer, input, pin, mode === 'local' || mode === 'external',
          revision => { selectedRevision = revision; });
      } catch (error) {
        if (mode !== 'local' || !(error instanceof DesignError) || error.code !== 'resource_limit') throw error;
        return componentProjectBrief(workspace, input.workingCopyId, pin, { error, selectedRevision });
      }
    },
    design_find_elements: async input => findElements(workspace, input, searchCursorKey, publication ? (await publication.metadata(input.workingCopyId))[0]?.contentRevision : undefined),
    design_find_usages: (input) => design.findUsages(input),
    design_inspect: (input, actor) => inspect(design, renderer, input, async render => {
      const { workingCopyId, artboardId, contentRevision } = render;
      const location = publication ? await publication.selectionLocation(workingCopyId, artboardId, contentRevision) : workspace.selectionLocation(workingCopyId, artboardId, contentRevision);
      return inspectCommentBoard(workspace, render, { location, allowCurrent: mode === 'local', signal: actor.signal });
    }, actor.signal),
    design_apply_changes: input => applyProjectFiles(workspace, input),
    design_extract_html_component: input => extractHtmlComponent(workspace, input),
    design_git_commit: input => commitDesignPaths(workspace, input),
    design_patch_files: input => patchFiles(workspace, input),
    design_batch_topology: async (input, actor) => {
      const run = async () => (mode === 'local' && actor.kind === 'human' ? await workspace.applyArtboardLayout(input) : undefined)
        ?? mutateTopologyBatch(workspace, input,
          actor.kind === 'agent' ? ids => assertNoDeletedThreads(review, input.workingCopyId, ids) : undefined);
      return mode === 'local' && input.steps.some(step => step.kind === 'delete')
        ? lifecycle.delete(input, 'design_batch_topology', actor, run) : run();
    },
    design_layout_page: input => layoutPage(workspace, input),
    design_create_artboard: async (input, actor) => {
      if (actor.kind === 'human' && input.mode === 'empty_sketch' && input.composition === undefined && !input.cloneFromArtboardId) {
        const result = await workspace.applyCanvasEdit({ kind: 'create', input });
        if (result?.artboardPatch) return { ...result, artboardId: result.artboardPatch.artboardId };
      }
      return createArtboard(workspace, input);
    },
    design_delete_artboard: async (input, actor) => {
      const run = async () => {
        const result = await workspace.applyCanvasEdit({ kind: 'delete', input });
        if (!result) throw new DesignError('service_unavailable', 'Artboard deletion returned no receipt');
        return result;
      };
      return mode === 'local' ? lifecycle.delete(input, 'design_delete_artboard', actor, run) : run();
    },
    design_restore_artboard: async (input, actor) => {
      if (input.group) {
        if (mode !== 'local') throw new DesignError('forbidden', 'Grouped restoration requires the project trash');
        return lifecycle.restoreArtboards(input, actor);
      }
      const run = async () => {
        const result = await workspace.applyCanvasEdit({ kind: 'restore', input });
        if (!result) throw new DesignError('service_unavailable', 'Artboard restoration returned no receipt');
        return result;
      };
      return mode === 'local' ? lifecycle.restoreLegacy(input, actor, run) : run();
    },
    design_duplicate_artboard: async (input, actor) => {
      if (mode === 'local' && actor.kind === 'human' && input.cloneContent === 'full' &&
        !input.name && !input.theme && !input.scenario && !input.copyTransitions &&
        (input.position || (!input.targetCanvasId && !input.targetPageId && input.placement?.mode === 'relative' &&
          input.placement.relativeToArtboardId === input.sourceArtboardId))) {
        const result = await workspace.applyCanvasEdit({ kind: 'duplicate', input });
        if (result?.artboardPatch) return { ...result, artboardId: result.artboardPatch.artboardId };
      }
      return duplicateArtboard(workspace, input);
    },
    design_set_artboard_reference: (input, actor) => setArtboardReference(workspace, input, actor.kind),
    design_upload_asset: input => assets.upload(input),
    design_list_assets: async input => {
      if (!publication) return assets.list(input);
      if (input.target.kind !== 'project') throw new DesignError('forbidden', 'Published asset inventory requires a published project');
      return assets.list({ ...input, contentRevision: input.contentRevision ?? (await publication.metadata(input.target.workingCopyId))[0]?.contentRevision });
    },
    design_delete_asset: input => assets.delete(input),
    design_upload_review_attachment: (input, actor) => {
      if (!review.uploadReviewImage) throw new DesignError('service_unavailable', 'Review images are unavailable');
      return review.uploadReviewImage(input, actor.signal);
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
      const run = () => workspace.mutateTopology(input, checkAgentDelete);
      if (mode === 'local' && input.kind === 'delete') return lifecycle.delete(input, 'design_mutate_topology', actor, run);
      const result = await run();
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
    design_create_comment: (input, actor) => review.createThread(input, actor.kind, undefined, actor.signal),
    design_reply_comment: (input, actor) => review.replyThread(input, actor.kind),
    design_set_comment_status: (input, actor) => review.setThreadStatus(input, actor.kind),
    design_delete_comment: (input, actor) => review.deleteThread(input, actor.kind),
    design_mark_addressed: (input, actor) => review.markAddressed(input, actor.kind),
    design_prepare_handoff: (input) => handoff(workspace, design, review, input),
    design_render: async (input, actor) => {
      const record = await renderer.render(input, actor.signal);
      if (actor.kind === 'human' && actor.trustedLocal) return record;
      const { dependencyPaths: _localInputs, ...result } = record;
      return result;
    },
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
}

export function createOperations(services: OperationServices): OperationDispatcher {
  const budget = services.budget ?? new WorkBudget();
  return dispatchOperations(services, createOperationHandlers({ ...services, budget }), budget);
}
