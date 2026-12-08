import { DesignError, jsonValueSchema } from '../../contracts/common.js';
import type { SnapshotReader, SnapshotTopology } from '../../contracts/project-read.types.js';
import type { EntityDescriptor, EntityIdentity } from './records.js';

export function descriptors(reader: SnapshotReader, { manifest, topology }: SnapshotTopology): EntityDescriptor[] {
  const canvases = new Map(topology.canvases.map(({ value }) => [value.id, value.pagePaths]));
  const pages = new Map(topology.pages.map(({ value }) => [value.id, value.artboardPaths]));
  const describe = (entityKind: EntityIdentity['entityKind'], path: string, value: { id: string }, parentId: string | null, siblings: string[] | undefined) => {
    const member = reader.members.get(path);
    if (!member || !siblings?.includes(path)) throw new DesignError('snapshot_unavailable', 'Descriptor is outside its saved topology.');
    return { entityKind, entityId: value.id, path, parentId, parentIndex: siblings.indexOf(path),
      descriptor: jsonObject(value), preservedDescriptorHash: member.hash };
  };
  return [
    ...topology.canvases.map(({ path, value }) => describe('canvas', path, value, null, manifest.canvases)),
    ...topology.pages.map(({ path, value }) => describe('page', path, value, value.canvasId, canvases.get(value.canvasId))),
    ...topology.artboards.map(({ path, value }) => describe('artboard', path, value, value.pageId, pages.get(value.pageId))),
  ];
}

function jsonObject(value: unknown): EntityDescriptor['descriptor'] {
  const object = jsonValueSchema.parse(JSON.parse(JSON.stringify(value)));
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new DesignError('invalid_input', 'Expected a descriptor.');
  return object;
}
