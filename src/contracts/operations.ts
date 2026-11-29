import { systemCatalogInputSchema } from './system-browser.schemas.js';
import { extractHtmlComponentSchema, type HtmlComponentPlan } from './legacy-component.js';
import { gitCommitInputSchema, type GitCommitResult } from './git-commit.js';
import { compareAgainstSchema, interactionsSchema } from './visual-replay.js';
import { dsLifecycleSchemas, type DsLifecycleOutputs } from './design-system-lifecycle.js';
import { createArtboardInputSchema, deleteArtboardInputSchema, duplicateArtboardInputSchema, restoreArtboardInputSchema, setArtboardReferenceInputSchema } from './artboard-topology.js';
import { createProjectInputSchema, cloneProjectInputSchema, archiveProjectInputSchema, restoreArchivedProjectInputSchema, purgeProjectInputSchema } from './managed-project.js';
import { patchFilesInputSchema, layoutPageInputSchema } from './project-files.js';
import { uploadAssetInputSchema, listAssetsInputSchema, deleteAssetInputSchema } from './assets.js';
import { listProjectComponentDirsInputSchema, manageProjectComponentDirsInputSchema } from './project-component-dirs.js';
import { uploadReviewImageSchema, type ReviewImage } from './review-image.js';
import type { ArtboardMutationResult, ReferenceArtboard } from '../project/artboard-operations.js';
import type { ManagedProjects } from '../project/managed-projects.js';
import type { ProjectAssets } from '../project/assets.js';
import type { ProjectComponentDirs, manageProjectComponentDirs } from '../project/project-component-dirs.js';
import type { layoutPage } from '../project/project-files.js';
import type { TopologyResult } from '../project/topology.js';
import { uiStateSchema } from './ui-session.js';
import { projectBriefInputSchema, type AuthoringProjectBrief, type ProjectBrief } from './project-brief.js';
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

const workingCopy = { workingCopyId: idSchema };
const page = { cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(200).optional() };
export const guideContentSchema = z.strictObject({ uri: z.literal(GUIDE_URI), mimeType: z.literal('text/markdown'), guide: guideIdentitySchema, text: z.string().regex(/\S/), view: z.enum(['compact', 'index', 'section', 'full']), section: z.string().optional() });
export const operationSchemas = {
  design_list_projects: z.strictObject({}),
  design_publish_changes: publicationPublishInputSchema.describe('Publish the exact configured Artifacts dev commit with optimistic current-publication checks. Requires a publisher credential. First call queues a durable job; repeat the identical payload and operationId after reconnect/restart to read running or terminal results. A new payload requires a new operationId. Receipt describes completion; currentPublication describes the current served pair.'),
  design_get_publication_status: publicationStatusInputSchema,
  design_prepare_source_export: prepareSourceExportSchema,
  design_get_source_export: getSourceExportSchema,
  design_get_guide: z.strictObject({ view: z.enum(['compact', 'index', 'section', 'full']).optional(), section: z.enum(['workflow', 'button-change', 'canvases-and-artboards', 'capture-and-export', 'comments-and-anchors', 'designing-screens', 'mcp-workflow', 'project-format']).optional() }).refine(input => (input.view === 'section') === Boolean(input.section), 'Only section view accepts and requires an allowlisted section').describe('Read the compact validated workflow by default. Use view:index for section IDs, view:section with section for one exact member, or view:full for all guide sections. The fixed resource always returns full text. No URI or path input.'),
  design_query_graph: graphQueryInputSchema.describe('Find native artboards by kind:artboard and a narrow query. MCP defaults to three rows; preserve contentRevision and selectors across cursors. Source-verified graph relations do not establish runtime interactions.'),
  design_open_project: z.strictObject({ rootPath: z.string().min(1).max(4096), create: z.boolean().optional(), name: z.string().trim().max(120).optional(), designSystemId: idSchema.optional() }),
  design_ensure_project_canvas: z.strictObject(workingCopy),
  design_create_project: createProjectInputSchema,
  design_clone_project: cloneProjectInputSchema,
  design_archive_project: archiveProjectInputSchema,
  design_restore_archived_project: restoreArchivedProjectInputSchema,
  design_purge_project: purgeProjectInputSchema,
  design_list_project_component_dirs: listProjectComponentDirsInputSchema,
  design_manage_project_component_dirs: manageProjectComponentDirsInputSchema,
  design_edit_project_metadata: z.strictObject({
    ...workingCopy,
    expectedMetadata: z.strictObject({ name: z.string().min(1), description: z.string().nullable() }),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).nullable(),
  }),
  design_update_project: z.strictObject({
    ...workingCopy,
    expectedRevision: revisionSchema,
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
  }).refine((input) => input.name !== undefined || input.description !== undefined, 'Specify name or description to update'),
  design_remove_project: z.strictObject({ ...workingCopy }),
  design_list_recents: listRecentsInputSchema,
  design_touch_recent: touchRecentInputSchema,
  ...dsLifecycleSchemas,
  design_list_design_systems: z.strictObject({}),
  design_register_design_system: z.strictObject({ rootPath: z.string().min(1).max(4096), systemId: idSchema.optional(), name: z.string().min(1).max(200).optional(), remote: z.string().min(1).max(2048).optional() }),
  design_clone_design_system: z.strictObject({ repository: z.string().min(1).max(4096), destination: z.string().min(1).max(4096), branch: z.string().min(1).max(256).optional(), designSubdir: relativePathSchema.optional(), systemId: idSchema.optional(), name: z.string().min(1).max(200).optional() }),
  design_update_design_system: z.strictObject({ systemId: idSchema, rootPath: z.string().min(1).max(4096).optional(), name: z.string().min(1).max(200).optional(), remote: z.string().min(1).max(2048).nullable().optional() }),
  design_remove_design_system: z.strictObject({ systemId: idSchema }),
  design_browse_design_system: z.strictObject({ systemId: idSchema, browser: systemBrowserInputSchema.shape.browser }),
  design_set_design_system_tokens: setDesignSystemTokensInputSchema.describe('Set structured design-system tokens with revision checks and validation.'),
  design_set_project_design_system: z.strictObject({ ...workingCopy, expectedRevision: revisionSchema, designSystemId: idSchema.nullable() }),
  design_get_context: contextInputSchema,
  design_get_system: getSystemInputSchema.describe('Read project-wide system metadata (MCP default, no expanded token catalogs/CSS), explicit detail:full for exact compiled tokens/CSS, or browser catalog/file/preview for saved sources. HTTP/CLI default remains full. Do not combine detail and browser. For reproducing one frame, prefer design_get_context detail:implementation and exact selected source chunks.'),
  design_get_project_brief: projectBriefInputSchema.describe('Read canonical tokens, design-system rules, a component tree and up to five reference PNGs. Use tokenFiles and additionalDocs with design_get_system browser:file for saved sources. Use canvasId or pageId to prioritize references. The sampled composition view is available with view:legacy.'),
  design_get_system_catalog: systemCatalogInputSchema,
  design_find_elements: findElementsInputSchema.describe('Search saved artboard markup by a comma-separated list of compound selectors, descendant text or structural hash. Scope by native IDs. Continue with the same filters and inspect coverage for dynamic content.'),
  design_find_usages: z.strictObject({ ...workingCopy, componentId: idSchema.optional(), variant: z.string().max(200).optional(), tokenPath: z.string().max(1024).optional(), ...page }),
  design_inspect: z.strictObject({ ...workingCopy, artboardId: idSchema, contentRevision: revisionSchema.optional(), renderId: idSchema.optional(), nodeId: idSchema.optional(), instanceId: idSchema.optional(), view: z.enum(['compact', 'full', 'comment']).optional(), scroll: observedSchema.shape.scroll.optional(), ...page }).describe('Inspect selected nodeId/instanceId at a render or saved source revision. MCP defaults to compact own text and bounded nodes; view:full is explicit. Confirmed ancestor mappings use one verified static snapshot/index per request.'),
  design_apply_changes: applyChangesInputSchema,
  design_extract_html_component: extractHtmlComponentSchema.describe('Extract a reusable project component. Shared extraction preserves existing artboard approvals. Explicitly set pending_approval for any affected artboard you have verified and want reviewed.'),
  design_git_commit: gitCommitInputSchema,
  design_validate: z.strictObject({ ...workingCopy, contentRevision: revisionSchema.optional(), scope: changeScopeSchema.optional(), artboardIds: z.array(idSchema).max(1000).optional(), visual: z.boolean().optional(),
    interactions: interactionsSchema.optional(), compareAgainst: compareAgainstSchema.optional(), fullPage: z.boolean().optional(),
  }).refine(input => !input.compareAgainst || input.artboardIds?.length === 1, { path: ['artboardIds'], message: 'Compare one explicitly selected artboard against the baseline' }),
  design_mutate_topology: topologyInputSchema,
  design_rename_canvas: renameCanvasInputSchema,
  design_batch_topology: batchTopologyInputSchema,
  design_create_artboard: createArtboardInputSchema,
  design_delete_artboard: deleteArtboardInputSchema,
  design_restore_artboard: restoreArtboardInputSchema,
  design_duplicate_artboard: duplicateArtboardInputSchema,
  design_set_artboard_reference: setArtboardReferenceInputSchema,
  design_layout_page: layoutPageInputSchema,
  design_patch_files: patchFilesInputSchema,
  design_upload_asset: uploadAssetInputSchema,
  design_list_assets: listAssetsInputSchema,
  design_delete_asset: deleteAssetInputSchema,
  design_upload_review_attachment: uploadReviewImageSchema,
  design_list_annotations: annotationListInputSchema,
  design_mutate_annotation: annotationMutationInputSchema,
  design_list_artboard_approvals: listArtboardApprovalsInputSchema.describe('List and filter all project artboards by approval status (pending_approval, in_progress, needs_rework, approved — single or array), canvasId, pageId, or search query, returning summary counts across all 4 statuses.'),
  design_set_artboard_approval: setArtboardApprovalInputSchema.describe('Set or clear one or more artboard statuses with an optional note and optimistic revision checks. After verifying your changes, explicitly set pending_approval for the artboards ready for review. Set approved or needs_rework ONLY on an explicit user request.'),
  design_set_artboard_appearance: setArtboardAppearanceInputSchema.describe('Fast incremental update of artboard name, viewport, placement, theme, background, border radius and reference properties.'),
  design_list_screen_transitions: listScreenTransitionsInputSchema.describe('List configured interactive click transitions across project artboards, optionally filtered by source artboardId, targetArtboardId, canvasId, or pageId.'),
  design_set_screen_transitions: setScreenTransitionsInputSchema.describe('Create, update, or remove interactive click transitions from elements (by nodeId/instanceId or CSS selector) to target artboards, supporting single or atomic batch updates with optimistic revision checks.'),
  design_list_comments: commentQuerySchema,
  design_get_comment_evidence: z.strictObject({ ...workingCopy, threadId: idSchema, paths: z.array(relativePathSchema).max(20).optional(), ...page }),
  design_create_comment: createThreadInputSchema,
  design_reply_comment: replyThreadInputSchema,
  design_set_comment_status: setThreadStatusInputSchema,
  design_delete_comment: deleteThreadInputSchema,
  design_mark_addressed: markAddressedInputSchema,
  design_prepare_handoff: z.strictObject({ ...workingCopy, threadIds: z.array(idSchema).max(1000).optional(), pageId: idSchema.optional(), allOpen: z.boolean().optional() }),
  design_render: renderRequestSchema,
  design_screenshot_artboard: screenshotArtboardInputSchema,
  design_screenshot_region: screenshotRegionInputSchema,
  design_screenshot_comment: screenshotCommentInputSchema,
  design_export: exportInputSchema,
  design_import: importInputSchema,
  design_restore_snapshot: z.strictObject({ ...workingCopy, snapshotRevision: revisionSchema, expectedRevision: revisionSchema }),
  design_save_ui_state: uiStateSchema.extend(workingCopy),
} as const;
export type OperationName = keyof typeof operationSchemas;
export type OperationInput<N extends OperationName> = z.input<(typeof operationSchemas)[N]>;
export type PortableProject = Omit<ProjectContext, 'rootPath'> & { designSystemRef?: DesignSystemRef; componentDirs?: string[] };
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
  componentDirs?: string[];
  canvases?: ProjectCanvasSummary[];
};
export interface ContextResult {
  reviewSequence?: number;
  sourceMatches?: { path: string; start: number; end: number; content: string; truncated: boolean }[];
  publication?: PublicationMetadata;
  guide?: GuideIdentity;
  projectId: string; workingCopyId: string; contentRevision: string; manifest: Manifest;
  coverage: Coverage; warnings: Diagnostic[]; skillVersions: Record<string, string>;
  navigationSelection?: NavigationSelection; topologyView?: 'compact'; topology?: ProjectTopology; approvalCounts?: ArtboardApprovalCounts; files?: (RevisionFile | FileContent)[]; system?: System | null;
  components?: Component[]; rules?: unknown; fileCount?: number; total?: number; nextCursor?: string;
  sketchArtboards?: (Pick<Artboard, 'theme' | 'viewport' | 'background'> & { artboardId: string; isEmptySketch: true; openSketchThreadCount?: number })[];
  referenceArtboards?: ReferenceArtboard[]; componentDirs?: string[]; projectComponentDirs?: ProjectComponentDirs['projectComponentDirs']; defaultWriteTarget?: string;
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
  design_get_system: SystemBrowserResult | { guide?: GuideIdentity; skillVersions?: Record<string, string>; system: System; components: Component[]; contentRevision: string; coverage: Coverage; rules: unknown; tokenBuild?: unknown; tokenSummary?: unknown; referenceArtboards?: ReferenceArtboard[] };
  design_get_project_brief: AuthoringProjectBrief | ProjectBrief;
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
export interface OperationActor { kind: 'human' | 'agent'; trustedLocal: boolean; canPublish?: boolean; uiSession?: string; channel?: 'mcp' }
export interface OperationDescription { name: OperationName; inputSchema: Record<string, unknown> }
export interface OperationDispatcher {
  execute<N extends OperationName>(name: N, input: OperationInput<N>, actor: OperationActor): Promise<OperationResult<OperationOutput<N>>>;
  execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>>;
  listOperations(actor?: OperationActor): OperationDescription[];
}
