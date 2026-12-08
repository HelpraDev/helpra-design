import type { Diagnostic } from '../contracts/common.js';
export type { RenderSelection } from '../project/snapshot-selection.js';

export interface RenderInputs { dependencies: string[]; inputs: ReadonlyMap<string, Uint8Array>; componentDirs?: readonly string[]; descriptors?: readonly string[]; importSpecifier?: string; tokenCss: string; tokenPaths: Record<string, string>; diagnostics: Diagnostic[]; dependencyDigest: string; standardPublicScreen?: boolean; emptySketch?: boolean; archiveWorkspaceNavigation?: true }
