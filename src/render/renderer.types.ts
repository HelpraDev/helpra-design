import type { SnapshotSelectionLocation } from '../contracts/project-read.types.js';
import type { ServiceMode } from '../contracts/service.types.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Rect } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { AnnotationProvider, RendererService } from '../contracts/render.js';
import type { ResourceStore } from './resources.js';

export interface RendererOptions { workspace: WorkspaceService; stateDir: string; controlOrigin?: string; previewOrigin?: string; mode?: ServiceMode; allowPrivateHttp?: boolean; publishedRevision?: (workingCopyId: string) => Promise<string | undefined>; selectionLocation?: (workingCopyId: string, artboardId: string, revision: string) => Promise<SnapshotSelectionLocation | undefined> }
export interface LocalRendererService extends RendererService {
 warmBuildWorker(): void;
 setAnnotationProvider(provider: AnnotationProvider): void;
 setOrigins(origins: { controlOrigin: string; previewOrigin: string }): void;
 handlePreview(request: IncomingMessage, response: ServerResponse): Promise<boolean>;
 getResource(id: string): ReturnType<ResourceStore['read']>;
 registerSelection(input: { workingCopyId: string; renderId: string; rect: Rect }): string;
}
