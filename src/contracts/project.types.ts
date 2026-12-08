import type { CanvasNameEdit } from './canvas-name.js';
import type { UiState } from './ui-session.js';
import type { Thread } from './review.js';
import type { z } from 'zod';
import type { Coverage, Diagnostic } from './common.js';
import type { ArtboardApprovalItem, SetArtboardApprovalInput, SetArtboardApprovalOutput } from './artboard-approval.js';
import type { ArtboardAppearanceUpdate, ArtboardPositionUpdate, SetArtboardAppearanceInput, SetArtboardAppearanceOutput } from './artboard-appearance.js';
import type { ArtboardTransitionsPatch, SetScreenTransitionsInput, SetScreenTransitionsOutput } from './screen-transition.js';
import type { OperationActor } from './operations.js';
import type { ProjectReadBudget, SnapshotReader, SnapshotReadOptions } from './project-read.types.js';
import type { SharedPackages } from '../project/shared-packages.js';
import type { manifestSchema, designLockSchema, designSystemRefSchema, externalDesignSystemPinSchema, entryPointSchema, canvasSchema, pageSchema, artboardSchema, applyChangesInputSchema, topologyInputSchema, importInputSchema, importReportSchema } from './project.schemas.js';

export type DesignSystemRef = z.infer<typeof designSystemRefSchema>;
export type ExternalDesignSystemPin = z.infer<typeof externalDesignSystemPinSchema>;
export type Manifest = z.infer<typeof manifestSchema>;
export type DesignLock = z.infer<typeof designLockSchema>;
export interface DesignSystemRegistryEntry { systemId: string; name: string; rootPath: string; gitRoot?: string; remote?: string; lastOpenedAt: string }
export interface DesignSystemCatalogItem extends DesignSystemRegistryEntry { branch?: string; gitCommit?: string; available: boolean; error?: string; connectedProjects: { workingCopyId: string; projectId: string; name: string }[] }
export type EntryPoint = z.infer<typeof entryPointSchema>;
export type Canvas = z.infer<typeof canvasSchema>;
export type Page = z.infer<typeof pageSchema>;
export type Artboard = z.infer<typeof artboardSchema>;
export interface Located<T> { path: string; value: T }
export interface ProjectTopology { canvases: Located<Canvas>[]; pages: Located<Page>[]; artboards: Located<Artboard>[] }
export interface RegistryEntry { workingCopyId: string; projectId: string; name?: string; rootPath: string; gitRoot?: string; designSubdir?: string; lastOpenedAt: string; uiState?: UiState }
export interface OpenProjectInput { rootPath: string; create?: boolean; name?: string; designSystemId?: string }
export interface ProjectContext { projectId: string; workingCopyId: string; rootPath: string; manifest: Manifest; gitCommit?: string; contentRevision: string; diagnostics: Diagnostic[] }
export interface RevisionFile { path: string; hash: string; size: number }
export interface RevisionRecord { contentRevision: string; gitCommit?: string; files: RevisionFile[]; coverage: Coverage; createdAt: string }
export interface ProjectRevisionContext { project: ProjectContext; revision: RevisionRecord }
export interface SnapshotRecord extends RevisionRecord { available: true }
export interface FileContent { path: string; content: string; hash: string }
export type ApplyChangesInput = z.infer<typeof applyChangesInputSchema>;
import type { ArtboardTopologyPatch } from './artboard-topology.js';

export interface ApplyChangesResult { workingCopyId: string; previousRevision: string; contentRevision: string; changedPaths: string[]; beforeSnapshot: string; afterSnapshot: string; impact: { artboardIds: string[] }; diagnostics: Diagnostic[]; artboardPatch?: ArtboardTopologyPatch; artboardPositions?: ArtboardPositionUpdate[] }
export type WorkspaceEvent =
  | { type: 'project-changed'; workingCopyId: string; contentRevision: string; changedPaths: string[]; verifiedPreviousRevision?: string; diagnostics: Diagnostic[]; approvalUpdates?: ArtboardApprovalItem[]; reviewSequence?: number; transitionUpdates?: ArtboardTransitionsPatch[]; appearanceUpdates?: ArtboardAppearanceUpdate[]; appearanceOperationId?: string; previousRevision?: string; projectMetadata?: { name: string; description: string | null }; canvasNameEdit?: CanvasNameEdit; artboardEdit?: Pick<ApplyChangesResult, 'previousRevision' | 'contentRevision' | 'artboardPatch'> }
  | { type: 'preview-invalidated'; workingCopyId: string; contentRevision: string; artboardIds: string[] }
  | { type: 'workflow-changed'; workingCopyId: string }
  | { type: 'review_changed'; workingCopyId: string; threadId?: string; thread?: Thread; artboardId?: string; action: 'created' | 'replied' | 'updated' | 'deleted' };
export interface WorkspaceService {
 readonly sharedPackages?: SharedPackages;
 workflowView?(): import('../project/workflow/projection.js').WorkflowView | undefined;
 listWorkingCopies(): Promise<RegistryEntry[]>;
 findWorkingCopy?(workingCopyId: string): RegistryEntry | undefined;
 openProject(input: OpenProjectInput): Promise<ProjectContext>;
 cloneProject(input: { repository: string; destination: string; branch?: string; designSubdir?: string }): Promise<ProjectContext>;
 resolveDesignSystemRoot?(workingCopyId: string): Promise<string | undefined>;
 getProject(workingCopyId: string): Promise<ProjectContext>;
 readManifest?(workingCopyId: string, revision?: string, options?: { canonical?: boolean }): Promise<Manifest>;
 getProjectRevision(workingCopyId: string, shareLiveRead?: boolean, signal?: AbortSignal, topologyRead?: boolean): Promise<ProjectRevisionContext>;
 readBytes(workingCopyId: string, path: string, revision?: string): Promise<Uint8Array>;
 writeMetadata(workingCopyId: string, path: string, content: string): Promise<void>;
 writeExport(workingCopyId: string, relativeName: string, bytes: Uint8Array): Promise<void>;
 exportFiles(workingCopyId: string, revision: string, maximumBytes?: number): Promise<{ path: string; bytes: Uint8Array }[]>;
 readFile(workingCopyId: string, path: string, revision?: string): Promise<FileContent>;
 revision(workingCopyId: string, budget?: ProjectReadBudget, signal?: AbortSignal, topologyRevision?: string): Promise<RevisionRecord>;
 getSnapshot(workingCopyId: string, revision: string): Promise<SnapshotRecord>;
 readSnapshotBytes(workingCopyId: string, path: string, revision: string): Promise<Uint8Array>;
 ensureSnapshot(workingCopyId: string, revision: string, options?: import('./project-read.types.js').SnapshotCheckpointOptions): Promise<SnapshotRecord>;
 scheduleCheckpointMaintenance?(workingCopyId: string, revision: string, admission?: boolean): void;
 leaseSnapshots?(workingCopyId: string, revisions: readonly string[], deadline: number, signal?: AbortSignal): Promise<boolean>;
 openSnapshot(workingCopyId: string, revision: string | undefined, options?: SnapshotReadOptions): Promise<SnapshotReader>;
 readLiveApprovalTopology?(workingCopyId: string): Promise<{ manifest: Manifest; topology: ProjectTopology; contentRevision: string } | undefined>;
 applyArtboardApproval?(input: SetArtboardApprovalInput, actor: OperationActor): Promise<SetArtboardApprovalOutput>;
 applyArtboardAppearance?(input: SetArtboardAppearanceInput, actor?: 'agent' | 'human'): Promise<SetArtboardAppearanceOutput>;
 applyScreenTransitions?(input: SetScreenTransitionsInput, actor: OperationActor): Promise<SetScreenTransitionsOutput>;
 applyFiles(input: ApplyChangesInput): Promise<ApplyChangesResult>;
 restore(input: { workingCopyId: string; snapshotRevision: string; expectedRevision: string }): Promise<ApplyChangesResult>;
 onChange(listener: (event: WorkspaceEvent) => void): () => void;
 close(): Promise<void>;
}
export type TopologyInput = z.infer<typeof topologyInputSchema>;
export type ImportInput = z.infer<typeof importInputSchema>;
export type ImportReport = z.infer<typeof importReportSchema>;
