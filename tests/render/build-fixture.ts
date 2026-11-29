import { randomUUID } from 'node:crypto';
import type { BuildInput } from '../../src/render/build.types.js';

export function buildFixture(stateDir: string, files: Record<string, string>, entry = 'index.html'): BuildInput {
 const renderId = `render-${randomUUID()}`;
 const revision = `sha256:${'a'.repeat(64)}`;
 return {
  stateDir, controlOrigin: 'http://127.0.0.1:4310', tokenCss: '',
  inputs: new Map(Object.entries(files).map(([file, source]) => [file, new TextEncoder().encode(source)])),
  artboard: { schemaVersion: 1, id: 'frame-a', pageId: 'page-a', name: 'Frame', order: 0, position: { x: 0, y: 0 }, viewport: { width: 640, height: 400 }, theme: 'light', entrypoint: { kind: 'html', path: entry }, scenario: { id: 'default' } },
  record: { renderId, channelId: randomUUID(), projectId: 'project-a', workingCopyId: 'wc-a', artboardId: 'frame-a', contentRevision: revision, theme: 'light', scenario: 'default', viewport: { width: 640, height: 400 }, rendererVersion: 'test', dependencyDigest: revision, status: 'ready', diagnostics: [], createdAt: new Date().toISOString() },
 };
}
