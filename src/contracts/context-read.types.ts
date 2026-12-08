import type { z } from 'zod';
import type { Artboard } from './project.js';
import type { sourceReferenceSchema } from './context-read.schemas.js';

export type NativeSourceRef = z.infer<typeof sourceReferenceSchema>;
export interface ImplementationSelection {
 canvas: { id: string; name: string; path: string }; page: { id: string; name: string; path: string };
 artboard: Artboard;
 render: { theme: Artboard['theme']; scenario: string; viewport: Artboard['viewport']; entrypoint: Artboard['entrypoint']; fixturePath?: string };
 system: { path: string; tokenPaths: string[]; rulePaths: string[]; componentRoot: string };
}
export interface SourceChunk {
 path: string; hash: string; size: number; mimeType: string; encoding: 'utf8' | 'base64';
 offset: number; nextOffset: number; complete: boolean; content: string;
}
export interface SourceWindow {
 bytes: Uint8Array;
 encoding: SourceChunk['encoding'];
}
export interface SelectedVerification {
 scope: 'selected-closure' | 'requested-files'; fullProjectAudit: false;
 supportedDependencyClosure: boolean; dynamicDependencies: 'unknown'; externalDependencies: 'unknown';
 usedTokens: 'unknown'; reactMappings: 'unknown'; responsiveBehavior: 'unknown';
}
