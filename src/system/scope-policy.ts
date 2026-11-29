import { DesignError, type ChangeScope } from '../contracts/common.js';
import type { ApplyChangesInput } from '../contracts/project.js';
import { analyzeFiles, resolveModule } from './source-analysis.js';
import type { DesignSnapshot } from './snapshot.js';
import { parseTokenLayer } from './token-parser.js';
import type { SourceFiles } from './tokens.js';
import type { UsageIndex } from './usage-index.js';

export function candidateFiles(files: SourceFiles, changes: ApplyChangesInput['changes']): Record<string, string> {
  const candidate = new Map(Object.entries(files));
  for (const change of changes) {
    if (change.content === null) candidate.delete(change.path);
    else candidate.set(change.path, change.encoding === 'base64' ? Buffer.from(change.content, 'base64').toString('utf8') : change.content);
  }
  return Object.fromEntries(candidate);
}

/** The claimed scope cannot hide changes to broader shared source inputs. */
export function assertSourceScope(snapshot: DesignSnapshot, index: UsageIndex, changes: ApplyChangesInput['changes'], scope: ChangeScope): void {
  if (scope.kind === 'project') return;
  const system = snapshot.system;
  const tokenFiles = system ? Object.values(system.tokens) : [];
  const systemFiles = [snapshot.manifest.designSystem, ...tokenFiles, ...Object.values(system?.rules ?? {}).map(rule => rule.path)];
  const analyses = analyzeFiles(snapshot.files);
  const distance = (source: string, target: string): number => {
    const queue: { path: string; distance: number }[] = [{ path: source, distance: 0 }];
    const seen = new Set<string>();
    while (queue.length) {
      const next = queue.shift();
      if (!next || seen.has(next.path)) continue;
      if (next.path === target) return next.distance;
      seen.add(next.path);
      for (const edge of analyses.get(next.path)?.imports ?? []) {
        const resolved = resolveModule(next.path, edge.specifier, snapshot.files);
        if (resolved) queue.push({ path: resolved, distance: next.distance + 1 });
      }
    }
    return Infinity;
  };
  for (const change of changes) {
    if (systemFiles.includes(change.path)) {
      if (scope.kind !== 'token' || !tokenFiles.includes(change.path)) throw new DesignError('invalid_input', 'Shared system files require token or project scope', { path: change.path });
    }
    const owners = snapshot.components.map(component => ({ component, distance: snapshot.componentPaths[component.id] === change.path || component.readme === change.path ? 0 : distance(component.source.path, change.path) })).filter(owner => Number.isFinite(owner.distance));
    const min = Math.min(...owners.map(owner => owner.distance));
    const closest = owners.filter(owner => owner.distance === min);
    if (closest.length && !((scope.kind === 'component' || scope.kind === 'variant') && closest.length === 1 && closest[0]?.component.id === scope.componentId)) throw new DesignError('invalid_input', 'Shared component source/dependencies require their actual owner scope', { path: change.path, componentIds: closest.map(owner => owner.component.id) });
    if (!closest.length && change.path.startsWith(`${snapshot.manifest.components}/`)) throw new DesignError('invalid_input', 'New shared library files require an explicit project scope', { path: change.path });
    if (scope.kind === 'artboard' && Object.entries(index.dependencies).some(([id, paths]) => id !== scope.artboardId && paths.includes(change.path))) throw new DesignError('invalid_input', 'This source input is also consumed by another artboard; use an explicit shared scope', { path: change.path });
    if (scope.kind === 'token' && !tokenFiles.includes(change.path)) throw new DesignError('invalid_input', 'Token scope may edit only the declared token source documents');
  }
  if (scope.kind === 'token' && system) {
    const candidate = candidateFiles(snapshot.files, changes);
    for (const [layer, file] of Object.entries(system.tokens)) {
      const root = layer === 'foundation' ? 'foundation' : 'semantic';
      const before = parseTokenLayer(file, snapshot.files[file], root).tokens;
      const after = parseTokenLayer(file, candidate[file], root).tokens;
      for (const path of new Set([...before.keys(), ...after.keys()])) if (path !== scope.tokenPath && JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path))) throw new DesignError('invalid_input', 'A token-scoped edit changed another token definition', { path: file, tokenPath: path });
    }
  }
}
