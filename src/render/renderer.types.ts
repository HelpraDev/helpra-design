import type { PreviewLeaseInput } from '../contracts/preview-lease.js';
import type { SnapshotSelectionLocation } from '../contracts/project-read.types.js';
import type { ServiceMode } from '../contracts/service.types.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Rect } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { AnnotationProvider, RendererService } from '../contracts/render.js';
import type { ResourceStore } from './resources.js';
import type { PreviewScope } from './preview.js';
import type { RenderRecord, VerifySavedRenderOptions } from '../contracts/render.js';
import type { ReplayChromium } from './replay-chromium.js';

export interface RendererOptions {
 workspace: WorkspaceService;
 stateDir: string;
 controlOrigin?: string;
 previewOrigin?: string;
 mode?: ServiceMode;
 allowPrivateHttp?: boolean;
 publishedRevision?: (workingCopyId: string) => Promise<string | undefined>;
 selectionLocation?: (workingCopyId: string, artboardId: string, revision: string) => Promise<SnapshotSelectionLocation | undefined>;
 isCurrentSelection?(workingCopyId: string, artboardId: string, revision: string): boolean;
 replayGrant?: (record: RenderRecord) => Promise<string>;
 readPreviewPins?(): Promise<ReadonlySet<string>>;
 launchReplay?(): Promise<ReplayChromium>;
}
export interface LocalRendererService extends RendererService {
 verifySavedRender(record: RenderRecord, options?: VerifySavedRenderOptions): Promise<void>;
 inspectCommentGeometry: RendererService['inspectDom'];
 startPreviewCache(): void;
 pinPreview(id: string, ttlMs: number): void;
 beginReplayShutdown(): void;
 setAnnotationProvider(provider: AnnotationProvider): void;
 setOrigins(origins: { controlOrigin: string; previewOrigin: string }): void;
 updateDisplayLease(input: PreviewLeaseInput, subject: string, credential: string): Promise<void>;
 handlePreview(request: IncomingMessage, response: ServerResponse, scope?: PreviewScope): Promise<boolean>;
 getResource(id: string): ReturnType<ResourceStore['read']>;
 registerSelection(input: { workingCopyId: string; renderId: string; rect: Rect }): string;
}
