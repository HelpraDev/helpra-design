import { DesignError } from '../contracts/common.js';
import type { SnapshotReader, SnapshotSelectionLocation } from '../contracts/project-read.types.js';
import { artboardSchema, canvasSchema, designLockSchema, manifestSchema, pageSchema, type Artboard, type Canvas, type Manifest, type Page } from '../contracts/project.js';
import type { z } from 'zod';
import { createConcurrencyLimiter } from '../shared/concurrency.js';
import { parseDescriptor } from './format.js';
import { readDescriptor, readSnapshotTopology } from './snapshot-topology.js';

const projectDescriptors = ['design.manifest.json', 'design.lock.json'] as const;

export interface RenderSelection {
 manifest: Manifest;
 artboard: Artboard;
 metadata: ReadonlyMap<string, Uint8Array>;
 descriptors: readonly string[];
}

async function publishedDescriptorPaths(
 reader: SnapshotReader, manifest: Manifest, location: SnapshotSelectionLocation, selectedCanvas: Canvas, selectedPage: Page,
): Promise<string[]> {
 const limit = createConcurrencyLimiter(8);
 async function readAll<T>(reads: readonly Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(reads)).map(result => {
   if (result.status === 'rejected') throw result.reason;
   return result.value;
  });
 }
 // Verified canvas and page headers name every descriptor. Only the selected artboard needs to be read.
 const canvases = await readAll(manifest.canvases.map(canvasPath =>
  canvasPath === location.canvasPath ? Promise.resolve(selectedCanvas) : limit(() => readDescriptor(reader, canvasPath, canvasSchema))));
 const pages = await readAll(canvases.flatMap(canvas => canvas.pagePaths.map(async pagePath => {
  const page = pagePath === location.pagePath ? selectedPage : await limit(() => readDescriptor(reader, pagePath, pageSchema));
  if (page.canvasId !== canvas.id) throw new DesignError('missing_reference', 'Page canvasId does not match its parent', { path: pagePath });
  return [pagePath, ...page.artboardPaths];
 })));
 return [...projectDescriptors, ...manifest.canvases, ...pages.flat()];
}

async function readPublishedSelection(reader: SnapshotReader, artboardId: string, location: SnapshotSelectionLocation): Promise<RenderSelection> {
 const files = [...projectDescriptors, location.artboardPath, location.pagePath, location.canvasPath];
 const metadata = new Map(await Promise.all(files.map(async file => [file, await reader.readBytes(file)] as const)));
 const read = <T>(file: string, schema: z.ZodType<T>): T => {
  const bytes = metadata.get(file);
  if (!bytes) throw new DesignError('snapshot_unavailable', 'Selected descriptor was not verified', { path: file });
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new DesignError('invalid_input', 'Saved descriptor is invalid JSON', { path: file }); }
  return parseDescriptor(value, file, schema);
 };
 const manifest = read('design.manifest.json', manifestSchema);
 read('design.lock.json', designLockSchema);
 const artboard = read(location.artboardPath, artboardSchema);
 const page = read(location.pagePath, pageSchema);
 const canvas = read(location.canvasPath, canvasSchema);
 if (artboard.id !== artboardId || artboard.pageId !== location.pageId || page.id !== location.pageId || page.canvasId !== location.canvasId || canvas.id !== location.canvasId || !page.artboardPaths.includes(location.artboardPath) || !canvas.pagePaths.includes(location.pagePath) || !manifest.canvases.includes(location.canvasPath)) throw new DesignError('snapshot_unavailable', 'Selected topology differs from the verified publication');
 return { manifest, artboard, metadata, descriptors: await publishedDescriptorPaths(reader, manifest, location, canvas, page) };
}

export async function readRenderSelection(reader: SnapshotReader, artboardId: string, location?: SnapshotSelectionLocation): Promise<RenderSelection> {
 if (location) return readPublishedSelection(reader, artboardId, location);
 const { manifest, topology } = await readSnapshotTopology(reader);
 const selected = topology.artboards.find(({ value }) => value.id === artboardId);
 if (!selected) throw new DesignError('missing_reference', 'Artboard does not exist in this revision');
 const page = topology.pages.find(({ value }) => value.id === selected.value.pageId);
 const canvas = topology.canvases.find(({ value }) => value.id === page?.value.canvasId);
 if (!page || !canvas) throw new DesignError('missing_reference', 'Selected artboard has no declared parent');
 const metadata = new Map<string, Uint8Array>();
 for (const file of [...projectDescriptors, canvas.path, page.path, selected.path]) metadata.set(file, await reader.readBytes(file));
 const descriptors = [...projectDescriptors, ...[topology.canvases, topology.pages, topology.artboards].flatMap(group => group.map(item => item.path))];
 return { manifest, artboard: selected.value, metadata, descriptors };
}
