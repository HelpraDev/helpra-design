import type { RenderRecord } from '../contracts/render.js';
import { hashBytes } from '../project/paths.js';

export const renderIdPattern = /^render-[a-f0-9-]{36}$/;
export type FrameIdentity = Pick<RenderRecord, 'workingCopyId' | 'artboardId' | 'visibilityVersion'>;
export type RenderIdentity = FrameIdentity & Pick<RenderRecord, 'contentRevision' | 'theme' | 'scenario' | 'viewport'>;

export function frameKey(record: FrameIdentity): string {
 return hashBytes(JSON.stringify([record.workingCopyId, record.artboardId, record.visibilityVersion]));
}

function sceneKey(record: RenderIdentity): readonly unknown[] {
 return [frameKey(record), record.theme, record.scenario, record.viewport.width, record.viewport.height];
}

export function renderKey(record: RenderIdentity): string {
 return JSON.stringify([...sceneKey(record), record.contentRevision]);
}

export function readyRenderKeys(record: RenderIdentity & Pick<RenderRecord, 'rendererVersion' | 'dependencyDigest'>) {
 return {
  frame: frameKey(record),
  revision: hashBytes(JSON.stringify([renderKey(record), record.rendererVersion, record.dependencyDigest])),
  build: hashBytes(JSON.stringify([...sceneKey(record), record.rendererVersion, record.dependencyDigest])),
 };
}
