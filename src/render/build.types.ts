import type { Diagnostic } from '../contracts/common.js';
import type { Artboard } from '../contracts/project.js';
import type { RenderRecord, SourceLocation } from '../contracts/render.js';

export interface BuiltOutput { root: string; files: string[]; entryFile: string; sources: Record<string, SourceLocation>; tokenPaths?: Record<string, string>; diagnostics: Diagnostic[]; archiveWorkspaceNavigation?: true }
export interface BuildInput { inputs: ReadonlyMap<string, Uint8Array>; record: RenderRecord; artboard: Artboard; stateDir: string; stagingId?: string; controlOrigin: string; componentDirs?: readonly string[]; descriptors?: readonly string[]; importSpecifier?: string; tokenCss: string; tokenPaths?: Record<string, string>; standardPublicScreen?: boolean; emptySketch?: boolean; archiveWorkspaceNavigation?: true; designSystemRoot?: string }
