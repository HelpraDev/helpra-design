import type { Diagnostic } from '../contracts/common.js';
import type { Artboard } from '../contracts/project.js';
import type { Component } from '../contracts/system.js';
import { inComponentLibrary } from '../project/component-library.js';
import { analyzeFiles, moduleClosure, resolveExport } from './source-analysis.js';
import { buildUsageIndex } from './usage-index.js';
import type { SourceFiles } from './tokens.js';

export interface ComponentCheck { component: Component; effectiveStatus: 'mock' | 'mapped' | 'verified'; diagnostics: Diagnostic[]; sourceImportsVerified: boolean; visualChecked: false }
export interface ComponentReport { components: ComponentCheck[]; diagnostics: Diagnostic[]; passed: boolean }

export function validateComponents(components: Component[], files: SourceFiles, artboards: Artboard[] = []): ComponentReport {
  const analyses = analyzeFiles(files);
  const checks = components.map(component => {
    const diagnostics: Diagnostic[] = [];
    const error = (code: string, message: string): void => { diagnostics.push({ code, message, severity: 'error', path: component.source.path, targetId: component.id }); };
    const source = analyses.get(component.source.path);
    if (!inComponentLibrary(component.source.path)) error('path_outside_root', 'Shared component source must be in the component library');
    if (!source) error('missing_reference', 'Component source is missing or has an unsupported source extension');
    const exportName = component.source.exportName ?? (component.source.kind === 'react' ? 'default' : undefined);
    if (exportName && !resolveExport(component.source.path, exportName, files, analyses)) error('missing_export', `Source does not export ${exportName}`);
    const closure = moduleClosure(component.source.path, files, analyses);
    if (component.source.kind === 'html' && !closure.some(file => (analyses.get(file)?.tags.length ?? 0) > 0)) error('missing_web_component', 'HTML shared source must register a literal Web Component tag');
    for (const baseId of component.baseComponentIds) {
      const base = components.find(candidate => candidate.id === baseId);
      if (!base) error('missing_reference', `Unknown base component ${baseId}`);
      else if (baseId === component.id || !closure.includes(base.source.path)) error('missing_base_import', `Specialized component must actually import base ${baseId}`);
    }
    if (!files[component.readme]?.trim()) error('missing_component_readme', 'Component README is missing or empty');
    const examples = component.examples.flatMap(example => {
      const entrypoint = example.entrypoint ?? artboards.find(artboard => artboard.id === example.artboardId)?.entrypoint;
      if (!entrypoint) { error('missing_component_example', `Example ${example.id} has no available entrypoint`); return []; }
      if (!moduleClosure(entrypoint.path, files, analyses).includes(component.source.path)) error('detached_component_example', `Example ${example.id} does not import the real component source`);
      const exampleBoard: Artboard = { schemaVersion: 1, id: example.id, name: example.name, pageId: 'example', order: 0, position: { x: 0, y: 0 }, viewport: { width: 800, height: 600 }, theme: 'light', entrypoint, scenario: { id: example.scenario ?? 'default' } };
      const reactExample = entrypoint.kind === 'react' && Boolean(example.entrypoint);
      const definition = reactExample ? resolveExport(entrypoint.path, entrypoint.exportName ?? 'default', files, analyses) : undefined;
      const body = definition && analyses.get(definition.path)?.exports.get(definition.name);
      if (reactExample && !body) error('missing_export', 'The example entrypoint does not export the declared React example');
      const variant = Object.keys(component.variants).find(name => name.toLowerCase() === example.name.toLowerCase());
      const usesSource = buildUsageIndex({ files, components, artboards: [exampleBoard], contentRevision: 'example' }, analyses).nodes.some(({ componentId, sourcePath, node }) =>
        componentId === component.id && (!reactExample || definition?.path === sourcePath && body && node.offset >= body.start && node.offset < body.end && (!variant || !node.dynamicVariant && node.variant === variant)));
      if (!usesSource) error('detached_component_example', `Example ${example.id} must instantiate the actual shared source, not only import it`);
      return [entrypoint];
    });
    const sourceImportsVerified = diagnostics.length === 0 && examples.length > 0;
    if (component.mappingStatus === 'verified' && !sourceImportsVerified) error('unverified_component_mapping', 'verified requires a valid source/export and real example imports for this revision');
    const effectiveStatus: ComponentCheck['effectiveStatus'] = component.mappingStatus === 'mock' ? 'mock' : sourceImportsVerified && component.mappingStatus === 'verified' ? 'verified' : 'mapped';
    return { component, effectiveStatus, diagnostics, sourceImportsVerified, visualChecked: false as const };
  });
  const byId = new Map(components.map(component => [component.id, component]));
  const cycle = (id: string, ancestors: Set<string>): boolean => {
    if (ancestors.has(id)) return true;
    return byId.get(id)?.baseComponentIds.some(base => cycle(base, new Set([...ancestors, id]))) ?? false;
  };
  const diagnostics = checks.flatMap(check => check.diagnostics);
  for (const component of components) if (cycle(component.id, new Set())) diagnostics.push({ code: 'component_cycle', message: 'Component base graph contains a cycle', severity: 'error', path: component.source.path, targetId: component.id });
  return { components: checks, diagnostics, passed: !diagnostics.some(item => item.severity === 'error') };
}
