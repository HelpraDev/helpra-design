import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Manifest, ProjectTopology } from '../contracts/project.js';
import { atomicProjectWrite, jsonText } from './paths.js';
import type { BatchTopologyInput } from './topology.js';

export const firstCanvasName = 'Canvas 1';
export const firstPageName = 'Page 1';
const deferredInitialization = new AsyncLocalStorage<boolean>();

export function withoutInitialCanvas<T>(register: () => Promise<T>): Promise<T> {
  return deferredInitialization.run(true, register);
}

export async function seedInitialCanvas(root: string, manifest: Manifest, options: {
  name?: string;
  artboards?: (pageId: string) => Promise<string[]>;
} = {}): Promise<void> {
  const canvasPath = 'canvases/main/canvas.json';
  const pagePath = 'canvases/main/pages/main/page.json';
  const canvasId = 'canvas-' + randomUUID();
  const pageId = 'page-' + randomUUID();
  const artboardPaths = await options.artboards?.(pageId) ?? [];
  await atomicProjectWrite(root, pagePath, jsonText({
    schemaVersion: 1, id: pageId, canvasId, name: firstPageName, artboardPaths, order: 0,
  }));
  await atomicProjectWrite(root, canvasPath, jsonText({
    schemaVersion: 1, id: canvasId, name: options.name ?? firstCanvasName, pagePaths: [pagePath], order: 0,
  }));
  manifest.canvases.push(canvasPath);
}

export function missingCanvasSteps(topology: ProjectTopology): BatchTopologyInput['steps'] {
  if (deferredInitialization.getStore()) return [];
  if (!topology.canvases.length) return [{ kind: 'create', entity: 'canvas', value: { name: firstCanvasName } }];
  return topology.canvases.filter(({ value }) => !value.pagePaths.length).map(({ value }) =>
    ({ kind: 'create', entity: 'page', parentId: value.id, value: { name: firstPageName } }));
}
