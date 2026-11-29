import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { Component } from '../contracts/system.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { collectRenderClosure } from '../render/inputs.js';
import { validateComponents } from './components.js';

/** Only a descriptor claiming verification needs its saved source and examples checked on a metadata read. */
export async function checkedComponentMetadata(reader: SnapshotReader, components: Component[]): Promise<Component[]> {
  const claims = components.filter(component => component.mappingStatus === 'verified');
  const artboards = claims.some(component => component.examples.some(example => !example.entrypoint && example.artboardId))
    ? (await readSnapshotTopology(reader)).topology.artboards.map(item => item.value) : [];
  const result: Component[] = [];
  for (const component of components) {
    if (component.mappingStatus !== 'verified') { result.push(component); continue; }
    const entries = component.examples.flatMap(example => {
      const entry = example.entrypoint ?? artboards.find(board => board.id === example.artboardId)?.entrypoint;
      return entry ? [entry.path] : [];
    });
    const paths = [component.source.path, component.readme, ...entries];
    let verified = false;
    if (paths.every(file => reader.members.has(file))) {
      try {
        const closure = await collectRenderClosure(reader, paths);
        const files = Object.fromEntries([...closure].map(([file, bytes]) => [file, new TextDecoder().decode(bytes)]));
        const related = [component, ...components.filter(base => component.baseComponentIds.includes(base.id))];
        const report = validateComponents(related, files, artboards);
        verified = report.components[0]?.effectiveStatus === 'verified';
      } catch (error) {
        if (!(error instanceof DesignError && ['missing_reference', 'unresolved_dependency', 'unsupported_asset_reference'].includes(error.code))) throw error;
      }
    }
    result.push(verified ? component : { ...component, mappingStatus: 'mapped' });
  }
  return result;
}
