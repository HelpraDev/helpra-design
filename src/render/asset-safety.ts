import { checkComponentBarrel, COMPONENT_BARREL, COMPONENT_LIBRARY } from '../project/component-library.js';
import type { InputReference } from './input-references.types.js';
import { inputReferences, resolveInputReference } from './input-references.js';

export interface VerifiedReference extends InputReference { member?: string }

/** Vite asset plugins read files outside module hooks, so verify their input closure first. */
export function assertAssetClosure(files: ReadonlyMap<string, Uint8Array>, componentDirs?: readonly string[], importSpecifier = COMPONENT_LIBRARY): Map<string, VerifiedReference[]> {
 const graph = new Map<string, VerifiedReference[]>();
 for (const [owner, bytes] of files) {
  const references = inputReferences(owner, bytes);
  graph.set(owner, references.map(reference => ({ ...reference, member: resolveInputReference(owner, reference, files, componentDirs, importSpecifier) })));
 }
 const barrel = files.get(COMPONENT_BARREL);
 if (barrel && [...graph.values()].some(edges => edges.some(edge => edge.kind === 'module' && (edge.value === COMPONENT_LIBRARY || edge.value === importSpecifier)))) {
  checkComponentBarrel(new TextDecoder().decode(barrel));
 }
 return graph;
}
