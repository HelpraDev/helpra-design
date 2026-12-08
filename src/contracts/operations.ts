import type { DesignSystemSkillFields, SystemSkillPage } from './design-system-skill.js';
import { systemCatalogInputSchema } from './system-browser.schemas.js';
import { extractHtmlComponentSchema, type HtmlComponentPlan } from './legacy-component.js';
import { gitCommitInputSchema, type GitCommitResult } from './git-commit.js';
import { compareAgainstSchema, interactionsSchema } from './visual-replay.js';
import { dsLifecycleSchemas, type DsLifecycleOutputs } from './design-system-lifecycle.js';
import { createArtboardInputSchema, deleteArtboardInputSchema, duplicateArtboardInputSchema, restoreArtboardInputSchema, setArtboardReferenceInputSchema } from './artboard-topology.js';
import { createProjectInputSchema, cloneProjectInputSchema, archiveProjectInputSchema, restoreArchivedProjectInputSchema, purgeProjectInputSchema } from './managed-project.js';
import { patchFilesInputSchema, layoutPageInputSchema } from './project-files.js';
import { uploadAssetInputSchema, listAssetsInputSchema, deleteAssetInputSchema } from './assets.js';
import { listProjectComponentDirsInputSchema, manageProjectComponentDirsInputSchema, type ComponentDirectoryEntry, type SharedPackageDirectory } from './project-component-dirs.js';
import { uploadReviewImageSchema, type ReviewImage } from './review-image.js';
import type { ArtboardMutationResult, ReferenceArtboard } from '../project/artboard-operations.js';
import type { ManagedProjects } from '../project/managed-projects.js';
import type { ProjectAssets } from '../project/assets.js';
import type { ProjectComponentDirs, manageProjectComponentDirs } from '../project/project-component-dirs.js';
import type { layoutPage } from '../project/project-files.js';
import type { TopologyResult } from '../project/topology.js';
import { uiStateSchema } from './ui-session.js';
import { projectBriefInputSchema, type AuthoringProjectBrief, type ComponentProjectBrief, type ProjectBrief } from './project-brief.js';
import { findElementsInputSchema, type FindElementsOutput } from './find-elements.js';
import type { NavigationSelection } from './context-navigation.types.js';
import { publicationPublishInputSchema } from './publication-publish.schemas.js';
import type { PublicationPublishResult } from './publication-publish.types.js';
import { publicationStatusInputSchema } from './publication-status.schemas.js';
import type { PublicationStatusResult } from './publication-status.types.js';
import { getSourceExportSchema, prepareSourceExportSchema } from './source-export.schemas.js';
import type { SourceExportResult } from './source-export.types.js';
import { z } from 'zod';
import { renameCanvasInputSchema, type CanvasNameEdit } from './canvas-name.js';
import { getSystemInputSchema, systemBrowserInputSchema } from './system-browser.schemas.js';
import type { SystemBrowserResult } from './system-browser.types.js';
import { graphQueryInputSchema } from './graph.schemas.js';
import type { GraphQueryResult } from './graph.types.js';
import type { GuideContent, GuideIdentity } from './guide.types.js';
import { contextInputSchema } from './context-read.schemas.js';
import type { ImplementationSelection, NativeSourceRef, SelectedVerification, SourceChunk } from './context-read.types.js';
import { guideIdentitySchema } from './publication.schemas.js';
import { GUIDE_URI } from '../guide/guide.constants.js';
import type { PublicationMetadata } from './publication.types.js';
import { changeScopeSchema, idSchema, relativePathSchema, revisionSchema, type ChangeScope, type Coverage, type Diagnostic, type JsonValue, type OperationResult } from './common.js';
import { applyChangesInputSchema, batchTopologyInputSchema, importInputSchema, topologyInputSchema, type ApplyChangesResult, type Artboard, type DesignSystemCatalogItem, type DesignSystemRef, type FileContent, type ImportReport, type Manifest, type ProjectContext, type ProjectTopology, type RegistryEntry, type RevisionFile } from './project.js';
import { observedSchema, commentQuerySchema, createThreadInputSchema, deleteThreadInputSchema, markAddressedInputSchema, replyThreadInputSchema, setThreadStatusInputSchema, type CommentItem, type CommentList, type DeleteThreadResult, type Thread } from './review.js';
import { exportInputSchema, renderRequestSchema, screenshotArtboardInputSchema, screenshotCommentInputSchema, screenshotRegionInputSchema, type CaptureRef, type DomInspection, type ExportResult, type RenderRecord } from './render.js';
import type { Component, System, Usage, UsageResult, ValidationReport } from './system.js';
import { annotationListInputSchema, annotationMutationInputSchema, type AnnotationListResult } from './annotations.js';
import {
  listArtboardApprovalsInputSchema,
  setArtboardApprovalInputSchema,
  type ArtboardApprovalCounts,
  type ListArtboardApprovalsOutput,
  type SetArtboardApprovalOutput,
} from './artboard-approval.js';
import {
  setArtboardAppearanceInputSchema,
  type SetArtboardAppearanceOutput,
} from './artboard-appearance.js';
import {
  listScreenTransitionsInputSchema,
  setScreenTransitionsInputSchema,
  type ListScreenTransitionsOutput,
  type SetScreenTransitionsOutput,
} from './screen-transition.js';
import {
  listRecentsInputSchema,
  touchRecentInputSchema,
  type ListRecentsOutput,
  type TouchRecentOutput,
} from './recents.js';
import {
  setDesignSystemTokensInputSchema,
  type SetDesignSystemTokensOutput,
} from './design-system-tokens.js';
import { getArtboardWorkflowSchema, listWorkflowStatusesSchema, manageWorkflowStatusesSchema, setArtboardWorkflowSchema,
  type WorkflowCatalog, type WorkflowReview } from './workflow.js';
import { projectEventsInputSchema, type ProjectEvents } from './project-events.js';
import { listTrashSchema, restoreEntitySchema, type RestoreEntityResult, type TrashList } from './trash.js';

const workingCopy = { workingCopyId: idSchema };
const page = { cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(200).optional() };
export const guideContentSchema = z.strictObject({ uri: z.literal(GUIDE_URI), mimeType: z.literal('text/markdown'), guide: guideIdentitySchema, text: z.string().regex(/\S/), view: z.enum(['compact', 'index', 'section', 'full']), section: z.string().optional() });
export const operationSchemas = {
  design_list_projects: z.strictObject({}).describe('List registered projects and their workingCopyId values. Use a workingCopyId to read or edit one project.'),
  design_publish_changes: publicationPublishInputSchema.describe('Publish the exact configured Artifacts dev commit with optimistic current-publication checks. Requires a publisher credential. First call queues a durable job; repeat the identical payload and operationId after reconnect/restart to read running or terminal results. A new payload requires a new operationId. Receipt describes completion; currentPublication describes the current served pair.'),
  design_get_publication_status: publicationStatusInputSchema,
  design_prepare_source_export: prepareSourceExportSchema,
  design_get_source_export: getSourceExportSchema,
  design_get_guide: z.strictObject({ view: z.enum(['compact', 'index', 'section', 'full']).optional(), section: z.enum(['workflow', 'button-change', 'canvases-and-artboards', 'capture-and-export', 'comments-and-anchors', 'designing-screens', 'mcp-workflow', 'project-format', 'extract-design-system']).optional() }).refine(input => (input.view === 'section') === Boolean(input.section), 'Only section view accepts and requires an allowlisted section').describe('Read the compact validated workflow by default. Use view:index for section IDs, view:section with section for one exact member, or view:full for all guide sections. The fixed resource always returns full text. No URI or path input.'),
  design_query_graph: graphQueryInputSchema.describe('Find native artboards by kind:artboard and a narrow query. MCP defaults to three rows; preserve contentRevision and selectors across cursors. Source-verified graph relations do not establish runtime interactions.'),
  design_open_project: z.strictObject({ rootPath: z.string().min(1).max(4096), create: z.boolean().optional(), name: z.string().trim().max(120).optional(), description: z.string().trim().max(1000).optional(), designSystemId: idSchema.optional() }).describe('Open a local design project at rootPath and return its workingCopyId and contentRevision. A trusted local owner can use create to initialize a new project there.'),
  design_ensure_project_canvas: z.strictObject({ ...workingCopy, operationId: idSchema.optional(), expectedRevision: revisionSchema.optional() }).describe('Initialize an editable canvas and page for a project that lacks them, using its workingCopyId.'),
  design_create_project: createProjectInputSchema.describe('Create a managed project with name and operationId. Choose an empty, starter or demo template and optionally link a registered designSystemId.'),
  design_clone_project: cloneProjectInputSchema.describe('Clone a repository with optional branch and designSubdir into managed storage with slug, or into a host destination as a trusted local owner. To copy an existing project, provide sourceWorkingCopyId and slug instead.'),
  design_archive_project: archiveProjectInputSchema.describe('Move a managed project to trash using workingCopyId and its current expectedRevision. Keep the returned trashId to restore or purge it.'),
  design_restore_archived_project: restoreArchivedProjectInputSchema.describe('Restore a managed project from trash using trashId. Supply newSlug if restoring it under a different name in managed storage.'),
  design_purge_project: purgeProjectInputSchema.describe('Permanently delete an archived project using trashId and confirmPurge set to true. Requires a trusted local owner.'),
  design_list_project_component_dirs: listProjectComponentDirsInputSchema.describe('List a project’s component directories and default write target. Set contentRevision to inspect saved content, or sourceId to page through a shared package. Use its contentHash with nextOffset and componentId to read a named source file.'),
  design_manage_project_component_dirs: manageProjectComponentDirsInputSchema.describe('Edit component directory connections using workingCopyId, expectedRevision and operationId. Add or remove a shared package with sourceId, or a project folder with relativePath. Shared packages are read-only.'),
  design_edit_project_metadata: z.strictObject({
    ...workingCopy, operationId: idSchema.optional(), expectedRevision: revisionSchema.optional(),
    expectedMetadata: z.strictObject({ name: z.string().min(1), description: z.string().nullable() }),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).nullable(),
  }).describe('Update a project’s name and description using workingCopyId and the previous expectedMetadata. Use null to clear the description.'),
  design_update_project: z.strictObject({
    ...workingCopy, operationId: idSchema.optional(),
    expectedRevision: revisionSchema,
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
  }).refine((input) => input.name !== undefined || input.description !== undefined, 'Specify name or description to update').describe('Update a project’s name, description or both with workingCopyId and the current expectedRevision. Use null to clear the description.'),
  design_remove_project: z.strictObject({ ...workingCopy }).describe('Unregister the local workingCopyId while keeping its project files on disk.'),
  design_list_recents: listRecentsInputSchema.describe('List recently opened canvases and design systems, with an optional limit. Filter by workingCopyId to find canvas visits for a specific project copy.'),
  design_touch_recent: touchRecentInputSchema.describe('Record a recently opened canvas or design system. Use kind canvas with workingCopyId and canvasId, or kind design_system with systemId.'),
  ...dsLifecycleSchemas,
  design_list_design_systems: z.strictObject({}).describe('List registered design systems with systemId, availability and connected projects.'),
  design_register_design_system: z.strictObject({ rootPath: z.string().min(1).max(4096), systemId: idSchema.optional(), name: z.string().min(1).max(200).optional(), remote: z.string().min(1).max(2048).optional() }).describe('Register an existing design system at local rootPath with optional name and remote metadata. Use its systemId for later reads and edits.'),
  design_clone_design_system: z.strictObject({ repository: z.string().min(1).max(4096), destination: z.string().min(1).max(4096), branch: z.string().min(1).max(256).optional(), designSubdir: relativePathSchema.optional(), systemId: idSchema.optional(), name: z.string().min(1).max(200).optional() }).describe('Clone a Git repository into a local destination and register its design system. Select branch and designSubdir when the system lives outside the default checkout or repository root.'),
  design_update_design_system: z.strictObject({ systemId: idSchema, rootPath: z.string().min(1).max(4096).optional(), name: z.string().min(1).max(200).optional(), expectedName: z.string().min(1).max(200).optional(), remote: z.string().min(1).max(2048).nullable().optional() }).describe('Update the local registry entry for systemId with a new rootPath, name or remote. For interactive rename, supply expectedName. Use remote null to clear the URL.'),
  design_remove_design_system: z.strictObject({ systemId: idSchema }).describe('Unregister systemId from the local catalog while keeping its source files on disk.'),
  design_browse_design_system: z.strictObject({ systemId: idSchema, browser: systemBrowserInputSchema.shape.browser }).describe('Browse a registered system by systemId and read its contentRevision for edits. Set browser.kind to catalog for file and preview metadata, file with an inventory path for source, or preview with previewId and theme for a rendered preview URL.'),
  design_set_design_system_tokens: setDesignSystemTokensInputSchema.describe('Apply typed token patches to systemId at the current system expectedRevision. Select each patch by kind to edit token values, optionally in one theme, or rename or delete a token.'),
  design_set_project_design_system: z.strictObject({ ...workingCopy, operationId: idSchema.optional(), expectedRevision: revisionSchema, designSystemId: idSchema.nullable() }).describe('Link a workingCopyId to a registered designSystemId or set designSystemId to null to detach it. Supply the project’s current expectedRevision.'),
  design_get_context: contextInputSchema,
  design_get_design_system: getSystemInputSchema.omit({ browser: true }).describe('Read the active project design system. Metadata includes SKILL.md as skillMarkdown up to 256 KiB, or skillDiagnostic. Follow its pinned detail:skill read for bounded SKILL.md bytes only. Pass nextCursor to receive the next chunk at the same contentRevision.'),
  design_get_system: getSystemInputSchema.describe('Read project-wide system metadata (MCP default), explicit detail:full for exact compiled tokens/CSS, or browser catalog/file/preview. HTTP/CLI default remains full. Metadata/full include SKILL.md as skillMarkdown up to 256 KiB, or skillDiagnostic. Pinned detail:skill returns only a bounded SKILL.md chunk, with nextCursor when more bytes remain. Do not combine detail and browser.'),
  design_get_project_brief: projectBriefInputSchema.describe('Read canonical tokens, design-system rules, a component tree and up to five reference PNGs. Use tokenFiles and additionalDocs with design_get_system browser:file for saved sources. Use canvasId or pageId to prioritize references. Authoring returns SKILL.md in designSystem.documents and designSystem.skillMarkdown up to 256 KiB. The 64 KiB sampled view:legacy returns designSystem.skillMarkdown when it fits. Follow skillDiagnostic.read or component-only skillRead for pinned detail:skill pages.'),
  design_get_system_catalog: systemCatalogInputSchema,
  design_find_elements: findElementsInputSchema.describe('Search saved artboard markup by a comma-separated list of compound selectors, descendant text or structural hash. Scope by native IDs. Continue with the same filters and inspect coverage for dynamic content.'),
  design_find_usages: z.strictObject({ ...workingCopy, componentId: idSchema.optional(), variant: z.string().max(200).optional(), tokenPath: z.string().max(1024).optional(), ...page }).describe('Find known component, variant or token usages in workingCopyId before a shared change. Check coverage for unresolved usages and continue with cursor as needed.'),
  design_inspect: z.strictObject({ ...workingCopy, artboardId: idSchema, contentRevision: revisionSchema.optional(), renderId: idSchema.optional(), nodeId: idSchema.optional(), instanceId: idSchema.optional(), view: z.enum(['compact', 'full', 'comment']).optional(), scroll: observedSchema.shape.scroll.optional(), ...page }).describe('Inspect selected nodeId/instanceId at a render or saved source revision. MCP defaults to compact own text and bounded nodes; view:full is explicit. Confirmed ancestor mappings use one verified static snapshot/index per request.'),
  design_apply_changes: applyChangesInputSchema.describe('Apply a batch of file writes or deletions using workingCopyId, operationId, expectedRevision and changeScope. Set each file’s expectedHash to its current hash or null for a new file, and set content to null to delete a file.'),
  design_extract_html_component: extractHtmlComponentSchema.describe('Extract a reusable project component. Shared extraction preserves existing artboard approvals. Explicitly set pending_approval for any affected artboard you have verified and want reviewed.'),
  design_git_commit: gitCommitInputSchema,
  design_validate: z.strictObject({ ...workingCopy, contentRevision: revisionSchema.optional(), scope: changeScopeSchema.optional(), artboardIds: z.array(idSchema).max(1000).optional(), visual: z.boolean().optional(),
    interactions: interactionsSchema.optional(), compareAgainst: compareAgainstSchema.optional(), fullPage: z.boolean().optional(),
  }).refine(input => !input.compareAgainst || input.artboardIds?.length === 1, { path: ['artboardIds'], message: 'Compare one explicitly selected artboard against the baseline' }).describe('Validate project source and references for workingCopyId at an optional contentRevision and scope. Set visual to capture render evidence and pass exactly one artboardId in artboardIds when using compareAgainst.'),
  design_mutate_topology: topologyInputSchema.describe('Apply one canvas, page or artboard operation such as create, move, reorder or delete. Specify entity and kind with workingCopyId, operationId and expectedRevision.'),
  design_rename_canvas: renameCanvasInputSchema.describe('Rename canvasId in workingCopyId with name and the current expectedRevision.'),
  design_batch_topology: batchTopologyInputSchema.describe('Apply ordered canvas, page and artboard steps atomically using workingCopyId, operationId and expectedRevision. Reference an earlier result with $prev.id or $prev[index].id.'),
  design_create_artboard: createArtboardInputSchema.describe('Create a frame on pageId using workingCopyId, operationId and expectedRevision, with a preset or viewport to size it. Start with an empty sketch, supply composition in recipe mode, or copy cloneFromArtboardId.'),
  design_delete_artboard: deleteArtboardInputSchema.describe('Remove artboardId from workingCopyId at expectedRevision. Keep operationId as the deletionOperationId for a later restore.'),
  design_restore_artboard: restoreArtboardInputSchema.describe('Restore a deleted artboard using its deletionOperationId, workingCopyId, a new operationId and the current expectedRevision.'),
  design_duplicate_artboard: duplicateArtboardInputSchema.describe('Duplicate sourceArtboardId in workingCopyId at expectedRevision with an operationId. Optionally set a target page or canvas, copy transitions or duplicate only the empty shell.'),
  design_set_artboard_reference: setArtboardReferenceInputSchema.describe('Set or clear the reference designation for artboardId or artboardIds in workingCopyId using isReference. Supply expectedRevision to guard against source changes and referenceNote to record what the frame demonstrates.'),
  design_layout_page: layoutPageInputSchema.describe('Reposition the artboards on pageId using grid, theme_columns or flow_horizontal mode. Supply workingCopyId and expectedRevision, and adjust gapX or gapY as needed.'),
  design_patch_files: patchFilesInputSchema.describe('Patch existing project files with oldText and newText hunks, using workingCopyId, operationId, expectedRevision and changeScope. Set each patch’s expectedHash to verify the file.'),
  design_upload_asset: uploadAssetInputSchema.describe('Upload base64 bytes with mimeType to a project or design-system target with assetPath and expectedRevision. Use target kind import_staging for a ZIP intended for design_import.'),
  design_list_assets: listAssetsInputSchema.describe('List asset paths and metadata for a project target with workingCopyId or a design_system target with systemId. Use contentRevision when reading saved project assets.'),
  design_delete_asset: deleteAssetInputSchema.describe('Delete an asset using its project or design-system target and assetPath, with operationId and the target’s expectedRevision.'),
  design_upload_review_attachment: uploadReviewImageSchema.describe('Upload a PNG, JPEG or WebP review image for workingCopyId using fileName, mimeType and base64. Use the returned attachment ID in a review message or approval.'),
  design_list_annotations: annotationListInputSchema.describe('Read text and note annotations for pageId in workingCopyId, optionally pinned to contentRevision.'),
  design_mutate_annotation: annotationMutationInputSchema.describe('Edit a page annotation using workingCopyId, pageId, operationId and expectedRevision. Set kind to create with a full text or note value, update with id and a partial value, or delete with id.'),
  design_list_artboard_approvals: listArtboardApprovalsInputSchema.describe('List and filter all project artboards by approval status (pending_approval, in_progress, needs_rework, approved — single or array), canvasId, pageId, or search query, returning summary counts across all 4 statuses.'),
  design_set_artboard_approval: setArtboardApprovalInputSchema.describe('Set or clear one or more artboard statuses with an optional note and optimistic revision checks. After verifying your changes, explicitly set pending_approval for the artboards ready for review. Set approved or needs_rework ONLY on an explicit user request.'),
  design_list_workflow_statuses: listWorkflowStatusesSchema.describe('List the four workflow categories and all statuses in workingCopyId. Use active status IDs for assignment and workflowVersion to guard changes. Editors can request counts of explicit assignments with includeUsage.'),
  design_get_artboard_workflow: getArtboardWorkflowSchema.describe('Read current status IDs, labels, colors, category counts, and the source, review, visibility, and workflow versions. Filter by page, artboards, status IDs or category. Continue with nextCursor and the same filters.'),
  design_set_artboard_workflow: setArtboardWorkflowSchema.describe('Assign one active status to all supplied artboards in a single change. Pass null to clear the explicit assignment. Use current source, review and workflow versions and a stable operationId. Review-only roles can approve or request changes. Use either category only when explicitly requested by the user.'),
  design_manage_workflow_statuses: manageWorkflowStatusesSchema.describe('Create, update, reorder or archive statuses in a project. Reorder takes the full active order of one category. Moving a status in use requires the current review revision and assignment count. Archiving a status in use requires a replacement in its category and the current review revision.'),
  design_list_project_events: projectEventsInputSchema.describe('Read project events newest first, including authors, timestamps and saved status transitions. Filter by object or action. Request includeDetails to see the saved name of deleted or restored objects. Continue with nextCursor and the same filters.'),
  design_list_trash: listTrashSchema.describe('Find deleted artboards, pages and canvases whose contents and discussions are preserved. Editors can filter by kind or original parent. Request includeDetails for saved names. Use the current visibilityVersion and item version to restore.'),
  design_restore_entity: restoreEntitySchema.describe('Restore an item from design_list_trash using its trashId, item version, current content revision and current visibilityVersion. Restoring a parent brings back the items deleted with it. Restore a deleted parent before an independently deleted child.'),
  design_set_artboard_appearance: setArtboardAppearanceInputSchema.describe('Fast incremental update of artboard name, viewport, placement, theme, background, border radius and reference properties.'),
  design_list_screen_transitions: listScreenTransitionsInputSchema.describe('List configured interactive click transitions across project artboards, optionally filtered by source artboardId, targetArtboardId, canvasId, or pageId.'),
  design_set_screen_transitions: setScreenTransitionsInputSchema.describe('Create, update, or remove interactive click transitions from elements (by nodeId/instanceId or CSS selector) to target artboards, supporting single or atomic batch updates with optimistic revision checks.'),
  design_list_comments: commentQuerySchema.describe('List review threads for workingCopyId, with optional thread, artboard, page, canvas or status filters. Use active for open and addressed together. The active and resolved filters return a scoped resolvedCount. Set order to newest for reverse creation order and waitForOriginals to false to skip pending original captures.'),
  design_get_comment_evidence: z.strictObject({ ...workingCopy, threadId: idSchema, paths: z.array(relativePathSchema).max(20).optional(), ...page }).describe('Read the observed and addressed revisions, validation and available source diff for threadId in workingCopyId. Filter by paths or continue with cursor.'),
  design_create_comment: createThreadInputSchema.describe('Start a review thread in workingCopyId with a target anchor, observed state, and a message or attachment. Supply original capture evidence when the target requires it.'),
  design_reply_comment: replyThreadInputSchema.describe('Reply to threadId in workingCopyId with text or an attachment. Use the current expectedThreadVersion. Set authorName to identify the replying agent.'),
  design_set_comment_status: setThreadStatusInputSchema.describe('Resolve or reopen threadId in workingCopyId at expectedThreadVersion. For bulk resolution, supply scope with expectedRevision and either pageId or canvasId to check current membership. This is a human review action.'),
  design_delete_comment: deleteThreadInputSchema.describe('Delete a review thread using workingCopyId, threadId and expectedThreadVersion. This is a human review action.'),
  design_mark_addressed: markAddressedInputSchema.describe('Mark a thread addressed after verified design changes. Supply workingCopyId, threadId, expectedThreadVersion, contentRevision, validationId, captureIds and a summary for human review.'),
  design_prepare_handoff: z.strictObject({ ...workingCopy, threadIds: z.array(idSchema).max(1000).optional(), pageId: idSchema.optional(), allOpen: z.boolean().optional() }).describe('Collect review threads, affected artboards, usage coverage and conflicting requirements for a handoff. Provide workingCopyId and optionally threadIds, pageId or allOpen.'),
  design_render: renderRequestSchema.describe('Render artboardId from workingCopyId and return a renderId and preview URL when ready. Pin contentRevision and optionally choose theme, scenario or viewport to reproduce a state.'),
  design_screenshot_artboard: screenshotArtboardInputSchema.describe('Capture a PNG of artboardId in workingCopyId with optional revision, theme or viewport overrides. Supply interactions for replay or compareAgainst for a visual diff.'),
  design_screenshot_region: screenshotRegionInputSchema.describe('Capture a region of a saved render as PNG. Supply workingCopyId, renderId and exactly one of selectionId or rect, with optional padding and scale.'),
  design_screenshot_comment: screenshotCommentInputSchema.describe('Capture original or current visual evidence for threadId in workingCopyId. Set mode explicitly and optionally scope to artboardId or include the drawing.'),
  design_export: exportInputSchema.describe('Export a saved design from workingCopyId as PNG, PDF, HTML or a source ZIP. Select scope by artboards, page, canvas or project and pin contentRevision when exact output matters.'),
  design_import: importInputSchema.describe('Preview an HTML or Claude ZIP import into workingCopyId at expectedRevision using inlineFiles, archiveResourceId or trusted local sourcePath. Use the returned planId to apply the import.'),
  design_restore_snapshot: z.strictObject({ ...workingCopy, snapshotRevision: revisionSchema, expectedRevision: revisionSchema, operationId: idSchema.optional() }).describe('Restore saved project files from snapshotRevision in workingCopyId using the current expectedRevision.'),
  design_save_ui_state: uiStateSchema.extend(workingCopy).describe('Save the editor camera, selection and optional pageId for workingCopyId. Remote calls require a browser session.'),
} as const;
export type OperationName = keyof typeof operationSchemas;
// Compile-time guard: keep lightweight OPERATION_NAMES in lockstep with operationSchemas.
type _MissingOperationNames = Exclude<OperationName, import('./operation-names.js').KnownOperationName>;
type _ExtraOperationNames = Exclude<import('./operation-names.js').KnownOperationName, OperationName>;
type _AssertExact<T extends never> = T;
export type _OperationNamesSyncCheck = _AssertExact<_MissingOperationNames | _ExtraOperationNames>;
export type OperationInput<N extends OperationName> = z.input<(typeof operationSchemas)[N]>;
export type PortableProject = Omit<ProjectContext, 'rootPath'> & { designSystemRef?: DesignSystemRef; componentDirs?: ComponentDirectoryEntry[] };
export interface ProjectCanvasSummary {
  id: string;
  name: string;
  pageCount: number;
  artboardCount: number;
  pendingApprovalCount: number;
}
export type PortableRegistryEntry = Omit<RegistryEntry, 'rootPath' | 'gitRoot'> & {
  publication?: PublicationMetadata;
  name?: string;
  description?: string;
  designSystemRef?: DesignSystemRef;
  pendingApprovalCount?: number;
  componentDirs?: ComponentDirectoryEntry[];
  sharedPackageDirs?: SharedPackageDirectory[];
  availableSharedPackages?: { sourceId: string; packageName: string }[];
  canvases?: ProjectCanvasSummary[];
  updatedAt?: string;
  projectFolder?: string;
};
export interface ContextResult {
 topologyIncomplete?: true;
  reviewSequence?: number;
  visibilityVersion?: number;
  sourceMatches?: { path: string; start: number; end: number; content: string; truncated: boolean }[];
  publication?: PublicationMetadata;
  guide?: GuideIdentity;
  projectId: string; workingCopyId: string; contentRevision: string; manifest: Manifest;
  coverage: Coverage; warnings: Diagnostic[]; skillVersions: Record<string, string>;
  navigationSelection?: NavigationSelection; topologyView?: 'compact'; topology?: ProjectTopology; approvalCounts?: ArtboardApprovalCounts; files?: (RevisionFile | FileContent)[]; system?: System | null;
  components?: Component[]; rules?: unknown; fileCount?: number; total?: number; nextCursor?: string;
  sketchArtboards?: (Pick<Artboard, 'theme' | 'viewport' | 'background'> & { artboardId: string; isEmptySketch: true; openSketchThreadCount?: number })[];
  referenceArtboards?: ReferenceArtboard[]; componentDirs?: ComponentDirectoryEntry[]; projectComponentDirs?: ProjectComponentDirs['projectComponentDirs']; defaultWriteTarget?: string;
  readMode?: 'implementation' | 'refs' | 'chunk' | 'full'; requestedRevision?: string;
  selection?: ImplementationSelection; verification?: SelectedVerification; sources?: NativeSourceRef[]; chunk?: SourceChunk;
}
export interface InspectionResult {
  projectId: string; workingCopyId: string; contentRevision: string; artboardId: string;
  mappingStatus: string; component: Component | null; source: { path?: string; exportName?: string; line?: number; hash?: string } | null;
  usages: Usage[]; coverage: Coverage; warnings: Diagnostic[]; dom?: DomInspection;
  nodeId?: string; instanceId?: string; componentMapping?: 'verified' | 'unknown'; confirmedAncestorNodeId?: string;
  projection?: { view: 'compact'; totalNodes: number; returnedNodes: number; totalUsages: number; componentBody: 'omitted'; ownText: 'observed' | 'unavailable'; totalWarnings: number; returnedWarnings: number };
  componentRef?: { id: string; name: string }; nextCursor?: string;
}
export interface HandoffResult {
  projectId: string; workingCopyId: string; contentRevision: string; threads: CommentItem[];
  attachments?: ReviewImage[]; approvals?: ListArtboardApprovalsOutput['artboards'];
  impact: { scope: ChangeScope; artboardIds: string[]; usageIds: string[]; coverage: Coverage; warnings: Diagnostic[] }[];
  conflicts: { property: string; threadIds: string[]; values: JsonValue[] }[]; warnings: Diagnostic[];
}
export interface SourceEvidenceDiff {
  path: string; beforeHash: string | null; afterHash: string | null;
  beforeContent?: string; afterContent?: string; contentUnavailable?: 'binary' | 'too-large';
}
export interface CommentEvidenceResult {
  projectId: string; workingCopyId: string; threadId: string; threadVersion: number;
  observedRevision: string; addressedRevision?: string; validation?: ValidationReport;
  attachments?: ReviewImage[];
  diffStatus: 'available' | 'not-addressed' | 'unavailable'; diff: SourceEvidenceDiff[];
  total: number; coverage: Coverage; warnings: Diagnostic[]; nextCursor?: string;
}
export interface OperationOutputMap extends DsLifecycleOutputs {
  design_list_projects: { projects: PortableRegistryEntry[] };
  design_publish_changes: PublicationPublishResult;
  design_get_publication_status: PublicationStatusResult;
  design_prepare_source_export: SourceExportResult;
  design_get_source_export: SourceExportResult;
  design_get_guide: GuideContent;
  design_open_project: PortableProject;
  design_ensure_project_canvas: { initialized: boolean };
  design_create_project: PortableProject;
  design_clone_project: PortableProject;
  design_archive_project: Awaited<ReturnType<ManagedProjects['archive']>>;
  design_restore_archived_project: PortableProject;
  design_purge_project: Awaited<ReturnType<ManagedProjects['purge']>>;
  design_list_project_component_dirs: ProjectComponentDirs;
  design_manage_project_component_dirs: Awaited<ReturnType<typeof manageProjectComponentDirs>>;
  design_edit_project_metadata: { name: string; description: string | null };
  design_update_project: ApplyChangesResult;
  design_remove_project: { removed: boolean; workingCopyId: string };
  design_list_recents: ListRecentsOutput;
  design_touch_recent: TouchRecentOutput;
  design_list_design_systems: { systems: DesignSystemCatalogItem[] };
  design_register_design_system: DesignSystemCatalogItem;
  design_clone_design_system: DesignSystemCatalogItem;
  design_update_design_system: DesignSystemCatalogItem;
  design_remove_design_system: { removed: boolean; systemId: string };
  design_browse_design_system: SystemBrowserResult;
  design_set_design_system_tokens: SetDesignSystemTokensOutput;
  design_set_project_design_system: ApplyChangesResult;
  design_query_graph: GraphQueryResult;
  design_get_context: ContextResult;
  design_get_design_system: Exclude<OperationOutputMap['design_get_system'], SystemBrowserResult>;
  design_get_system: SystemBrowserResult | SystemSkillPage | (DesignSystemSkillFields & { guide?: GuideIdentity; skillVersions?: Record<string, string>; system: System; components: Component[]; contentRevision: string; coverage: Coverage; rules: unknown; tokenBuild?: unknown; tokenSummary?: unknown; referenceArtboards?: ReferenceArtboard[] });
  design_get_project_brief: AuthoringProjectBrief | ProjectBrief | ComponentProjectBrief;
  design_get_system_catalog: SystemBrowserResult | { view: 'summary'; system: { id: string; name: string };
    componentCount: number; ruleCount: number; tokenSummary: unknown; contentRevision: string; coverage: Coverage };
  design_find_elements: FindElementsOutput;
  design_find_usages: UsageResult;
  design_inspect: InspectionResult;
  design_apply_changes: ApplyChangesResult;
  design_extract_html_component: HtmlComponentPlan;
  design_git_commit: GitCommitResult;
  design_validate: ValidationReport;
  design_mutate_topology: ApplyChangesResult;
  design_rename_canvas: CanvasNameEdit;
  design_batch_topology: TopologyResult;
  design_create_artboard: ArtboardMutationResult;
  design_delete_artboard: ApplyChangesResult;
  design_restore_artboard: ApplyChangesResult;
  design_duplicate_artboard: ArtboardMutationResult;
  design_set_artboard_reference: ApplyChangesResult;
  design_layout_page: Awaited<ReturnType<typeof layoutPage>>;
  design_patch_files: ApplyChangesResult;
  design_upload_asset: Awaited<ReturnType<ProjectAssets['upload']>>;
  design_list_assets: Awaited<ReturnType<ProjectAssets['list']>>;
  design_delete_asset: Awaited<ReturnType<ProjectAssets['delete']>>;
  design_upload_review_attachment: ReviewImage;
  design_list_annotations: AnnotationListResult;
  design_mutate_annotation: AnnotationMutationResult;
  design_list_artboard_approvals: ListArtboardApprovalsOutput;
  design_set_artboard_approval: SetArtboardApprovalOutput;
  design_list_workflow_statuses: WorkflowCatalog;
  design_get_artboard_workflow: WorkflowReview;
  design_set_artboard_workflow: WorkflowReview;
  design_manage_workflow_statuses: WorkflowCatalog;
  design_list_project_events: ProjectEvents;
  design_list_trash: TrashList;
  design_restore_entity: RestoreEntityResult;
  design_set_artboard_appearance: SetArtboardAppearanceOutput;
  design_list_screen_transitions: ListScreenTransitionsOutput;
  design_set_screen_transitions: SetScreenTransitionsOutput;
  design_list_comments: CommentList;
  design_get_comment_evidence: CommentEvidenceResult;
  design_create_comment: Thread;
  design_reply_comment: Thread;
  design_set_comment_status: Thread;
  design_delete_comment: DeleteThreadResult;
  design_mark_addressed: Thread;
  design_prepare_handoff: HandoffResult;
  design_render: RenderRecord;
  design_screenshot_artboard: CaptureRef;
  design_screenshot_region: CaptureRef;
  design_screenshot_comment: CaptureRef;
  design_export: ExportResult;
  design_import: ImportReport;
  design_restore_snapshot: ApplyChangesResult;
  design_save_ui_state: PortableRegistryEntry;
}
export interface AnnotationMutationResult extends ApplyChangesResult { pageId: string; annotationId: string }
export type OperationOutput<N extends OperationName> = OperationOutputMap[N];
export interface OperationActor { kind: 'human' | 'agent'; trustedLocal: boolean; canPublish?: boolean; editorTopologyOffset?: number; uiSession?: string; channel?: 'mcp'; signal?: AbortSignal }
export interface OperationDescription { name: OperationName; inputSchema: Record<string, unknown> }
export interface OperationDispatcher {
  execute<N extends OperationName>(name: N, input: OperationInput<N>, actor: OperationActor): Promise<OperationResult<OperationOutput<N>>>;
  execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>>;
  listOperations(actor?: OperationActor): OperationDescription[];
  listOperationNames?(actor?: OperationActor): OperationName[];
}
