import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { ComponentDirectoryEntry, SharedPackageDirectory, listProjectComponentDirsInputSchema } from '../contracts/project-component-dirs.js';
import { componentDirectoryId } from './component-aliases.js';
import type { SharedPackages } from './shared-packages.js';

const sharedDirectoryId = (sourceId: string) => componentDirectoryId('shared_package:' + sourceId);
export const directoryId = (entry: ComponentDirectoryEntry) => typeof entry === 'string' ? componentDirectoryId(entry) : sharedDirectoryId(entry.sourceId);
type Query = Pick<z.output<typeof listProjectComponentDirsInputSchema>, 'sourceId' | 'componentId' | 'offset' | 'limit' | 'contentHash'>;

export async function sharedPackageDirectories(
  registry: SharedPackages | undefined, entries: readonly ComponentDirectoryEntry[], workingCopyId: string,
  contentRevision?: string, query: Query = {}, systemId?: string,
) {
  const attached = entries.filter(entry => typeof entry !== 'string');
  if (query.sourceId && !attached.some(entry => entry.sourceId === query.sourceId))
    throw new DesignError('missing_reference', 'Shared package is not connected to this project');
  return Promise.all(attached.filter(entry => !query.sourceId || entry.sourceId === query.sourceId).map(async entry => {
    const { sourceId } = entry;
    const identity = { ...entry, dirId: sharedDirectoryId(sourceId), isDefaultWriteTarget: false as const };
    const source = contentRevision ? await registry?.historical(workingCopyId, contentRevision, sourceId) : await registry?.capture(sourceId, systemId);
    const tree = source && registry?.tree(sourceId, source);
    if (query.contentHash && tree?.contentHash !== query.contentHash)
      throw new DesignError('source_conflict', 'Shared package content changed. Restart the listing.');
    if (!tree || !source) {
      if (query.componentId) throw new DesignError('missing_reference', 'Shared package is unavailable');
      const label = registry?.list(systemId).find(item => item.sourceId === sourceId)?.packageName ?? sourceId;
      return { directory: { ...identity, label, available: false } satisfies SharedPackageDirectory };
    }
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 150;
    const page = tree.components.slice(offset, offset + limit);
    const directory = { ...identity, ...tree, available: true, label: tree.packageName, components: page,
      componentCount: tree.components.length, ...(offset + limit < tree.components.length ? { nextOffset: offset + limit } : {}),
    } satisfies SharedPackageDirectory;
    if (!query.componentId) return { directory };
    const node = [...tree.components, ...tree.tokens].find(node => node.id === query.componentId);
    const file = source.files.find(file => file.path === node?.path);
    if (!node || !file) throw new DesignError('missing_reference', 'Unknown shared package component');
    return { directory, sharedComponent: { ...node, content: file.content } };
  }));
}
