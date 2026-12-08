import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { checkComponentBarrel, COMPONENT_BARREL } from '../project/component-library.js';
import { hasInputReferences, inputReferences, resolveRenderDependency } from './input-references.js';

const MAX_DEPENDENCY_SOURCE_BYTES = 1024 * 1024;
const MAX_CLOSURE_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_CLOSURE_REFERENCES = 20_000;

/** Prove a member is reachable without loading its contents or unrelated render assets. */
export async function renderClosureIncludes(reader: SnapshotReader, roots: string[], target: string,
 componentDirs: readonly string[]): Promise<boolean> {
 if (!reader.members.has(target)) return false;
 const pending = [...new Set(roots)];
 const seen = new Set(pending);
 if (seen.has(target)) return true;
 let remainingBytes = MAX_CLOSURE_SOURCE_BYTES, remainingReferences = MAX_CLOSURE_REFERENCES;
 let incomplete = false;
 for (const owner of pending) {
  if (!hasInputReferences(owner)) continue;
  const file = reader.members.get(owner);
  if (!file) throw new DesignError('missing_reference', 'Dependency source is outside the saved revision', { path: owner });
  if (file.size > MAX_DEPENDENCY_SOURCE_BYTES || file.size > remainingBytes) {
   incomplete = true;
   continue;
  }
  remainingBytes -= file.size;
  const bytes = await reader.readBytes(owner);
  if (owner === COMPONENT_BARREL) checkComponentBarrel(new TextDecoder().decode(bytes));
  const references = inputReferences(owner, bytes);
  remainingReferences -= references.length;
  if (remainingReferences < 0) throw new DesignError('resource_limit', 'Selected dependency inventory has too many references');
  for (const reference of references) {
   const dependency = resolveRenderDependency(owner, reference, reader.members, componentDirs);
   if (dependency === target) return true;
   if (dependency && !seen.has(dependency)) {
    seen.add(dependency);
    pending.push(dependency);
   }
  }
 }
 if (incomplete) throw new DesignError('resource_limit', 'Selected dependency inventory exceeds its source byte limit');
 return false;
}
