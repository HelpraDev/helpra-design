import { createHash } from 'node:crypto';
import { DesignError, type Coverage, type Diagnostic } from '../contracts/common.js';
import type { Artboard } from '../contracts/project.js';
import type { Component, Usage, UsageResult } from '../contracts/system.js';
import { inComponentLibrary } from '../project/component-library.js';
import { isControlledModule } from '../render/module-policy.constants.js';
import { analyzeFiles, moduleClosure, resolveExport, resolveModule, selectedExports, type ModuleAnalysis, type SourceNode } from './source-analysis.js';
import { dependentTokenPaths, type CatalogToken, type SourceFiles } from './tokens.js';

export interface UsageIndex { contentRevision: string; usages: Usage[]; coverage: Coverage; warnings: Diagnostic[]; dependencies: Record<string, string[]>; nodes: IndexedNode[]; tokenCatalog: CatalogToken[] }
export interface IndexedNode { artboardId: string; sourcePath: string; node: SourceNode; componentId?: string }
export interface IndexInput { files: SourceFiles; components: Component[]; artboards: Artboard[]; contentRevision: string; tokens?: CatalogToken[] }
const hash = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const ASSET_OR_DATA = /\.(?:json|svg|png|jpe?g|gif|webp|avif|ico|apng|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|pdf|txt|md|csv)$/i;

function componentForNode(node: SourceNode, file: string, closure: string[], components: Component[], files: SourceFiles, analyses: Map<string, ModuleAnalysis>): Component | undefined {
  for (const component of components) {
    if (component.mappingStatus === 'mock' || !inComponentLibrary(component.source.path)) continue;
    if (component.source.kind === 'html' && closure.includes(component.source.path)) {
      const registered = analyses.get(component.source.path)?.tags ?? [];
      if (registered.includes(node.tag)) return component;
    }
    if (component.source.kind !== 'react') continue;
    const matches = (target: ReturnType<typeof resolveExport>) =>
      target?.path === component.source.path && target.name === (component.source.exportName ?? 'default');
    if (node.namespaceMember) {
      const { path, name } = node.namespaceMember;
      if (matches(resolveExport(path, name, files, analyses))) return component;
    } else for (const entry of analyses.get(file)?.imports ?? []) {
      if (entry.dynamic) continue;
      const module = resolveModule(file, entry.specifier, files);
      if (!module) continue;
      for (const binding of entry.bindings) {
        if (!binding.namespace && binding.imported !== '*' && node.tag === binding.local &&
          matches(resolveExport(module, binding.imported, files, analyses))) return component;
      }
    }
  }
  return undefined;
}

export function buildUsageIndex(input: IndexInput, analyses = analyzeFiles(input.files)): UsageIndex {
  const usages: Usage[] = [];
  const usageIds = new Set<string>();
  const sourceHashes = new Map<string, string>();
  const overrideChecks = new Map<string, boolean>();
  const nodes: IndexedNode[] = [];
  const warnings: Diagnostic[] = [];
  const dependencies: Record<string, string[]> = {};
  const tokensByCss = new Map(input.tokens?.map(token => [token.cssName, token.path]));
  const componentFiles = new Set(input.components.flatMap(component => moduleClosure(component.source.path, input.files, analyses)));
  const sharedTags = new Set(input.components.flatMap(component => analyses.get(component.source.path)?.tags ?? []));
  const sharedClasses = new Set([...componentFiles].flatMap(file => (analyses.get(file)?.styleSelectors ?? []).flatMap(selector => [...selector.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g)].flatMap(match => match[1] ? [match[1]] : []))));
  const overridesShared = (selector: string): boolean => /\[[^\]]*data-component/.test(selector) || [...sharedTags].some(tag => new RegExp(`(^|[^a-zA-Z0-9_-])${tag}($|[^a-zA-Z0-9_-])`).test(selector)) || [...selector.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g)].some(match => sharedClasses.has(match[1] ?? ''));
  const add = (artboardId: string, file: string, kind: Usage['kind'], detail: { componentId?: string; variant?: string; tokenPath?: string; line?: number }, confidence: Usage['confidence'], identity?: number): void => {
    const id = `usage:${createHash('sha256').update(JSON.stringify([artboardId, file, kind, detail, identity])).digest('hex').slice(0, 24)}`;
    if (usageIds.has(id)) return;
    usageIds.add(id);
    let sourceHash = sourceHashes.get(file);
    if (sourceHash === undefined) {
      sourceHash = hash(input.files[file] ?? '');
      sourceHashes.set(file, sourceHash);
    }
    const source = { path: file, hash: sourceHash, ...(detail.line ? { line: detail.line } : {}) };
    const { line: _line, ...fields } = detail;
    usages.push({ id, artboardId, source, kind, confidence, ...fields });
  };
  for (const artboard of input.artboards) {
    const closure = moduleClosure(artboard.entrypoint.path, input.files, analyses);
    dependencies[artboard.id] = closure;
    for (const file of closure) {
      const analysis = analyses.get(file);
      // Imported images/JSON/fonts are known leaf inputs, not executable source modules.
      if (!analysis && Object.hasOwn(input.files, file) && ASSET_OR_DATA.test(file) && file !== artboard.entrypoint.path) continue;
      if (!analysis) { warnings.push({ code: 'missing_source', message: 'Entrypoint or dependency is missing/unsupported', severity: 'warning', path: file, targetId: artboard.id }); add(artboard.id, file, 'dynamic', {}, 'unknown'); continue; }
      for (const dependency of analysis.imports) {
        const resolved = resolveModule(file, dependency.specifier, input.files);
        const reexports = analysis.reexports.filter(edge => edge.specifier === dependency.specifier && edge.exported !== '*');
        const selections = resolved ? selectedExports(dependency, resolved) : [];
        if (resolved) for (const edge of reexports) selections.push({ path: resolved, name: edge.imported });
        if (selections.some(({ path, name }) => (name === '*' || /\.[cm]?[jt]sx?$/.test(path)) && !resolveExport(path, name, input.files, analyses))
          || !resolved && reexports.some(edge => edge.imported === '*')) {
          warnings.push({ code: 'missing_export', message: 'A selected module export could not be verified', severity: 'warning', path: file, targetId: artboard.id });
          add(artboard.id, file, 'dynamic', { line: dependency.line }, 'unknown');
        }
        if (dependency.dynamic || !resolved && dependency.specifier.startsWith('.')) {
          warnings.push({ code: dependency.dynamic ? 'unknown_dynamic_usage' : 'missing_import', message: dependency.dynamic ? 'Dynamic import requires runtime coverage' : `Unresolved import ${dependency.specifier}`, severity: 'warning', path: file, targetId: artboard.id });
          add(artboard.id, file, 'dynamic', { line: dependency.line }, 'unknown');
        } else if (!resolved && !isControlledModule(dependency.specifier, artboard.entrypoint.kind)) {
          warnings.push({ code: 'external_dependency_usage', message: `External module ${dependency.specifier} is outside the static source index`, severity: 'warning', path: file, targetId: artboard.id });
          add(artboard.id, file, 'dynamic', { line: dependency.line }, 'unknown');
        }
      }
      if (!componentFiles.has(file) && !overrideChecks.has(file)) overrideChecks.set(file, analysis.styleSelectors.some(overridesShared));
      if (!componentFiles.has(file) && overrideChecks.get(file)) warnings.push({ code: 'local_component_override', message: 'Canvas styles target a shared tag, class or component attribute; move the rule into a named shared variant', severity: 'error', path: file, targetId: artboard.id });
      if (analysis.unknownLibraryUsage) {
        warnings.push({ code: 'unresolved_library_usage', message: 'A namespace use could not be traced to a static component', severity: 'warning', path: file, targetId: artboard.id });
        add(artboard.id, file, 'dynamic', {}, 'unknown');
      }
      if (analysis.dynamic) {
        add(artboard.id, file, 'dynamic', {}, 'unknown');
        warnings.push({ code: 'incomplete_source_analysis', message: 'Computed props/imports or component CSS selectors need explicit review', severity: 'warning', path: file, targetId: artboard.id });
      }
      for (const node of analysis.nodes) {
        const component = componentForNode(node, file, closure, input.components, input.files, analyses);
        nodes.push({ artboardId: artboard.id, sourcePath: file, node, ...(component ? { componentId: component.id } : {}) });
        if (component) {
          const variant = node.dynamicVariant ? undefined : node.variant ?? (component.variants.default ? 'default' : undefined);
          add(artboard.id, file, component.source.kind === 'react' ? 'react-import' : 'html-module', { componentId: component.id, ...(variant ? { variant } : {}), line: node.line }, 'verified', node.offset);
          if (node.dynamicVariant || variant && !Object.hasOwn(component.variants, variant) || !variant && Object.keys(component.variants).length > 1) {
            add(artboard.id, file, 'dynamic', { componentId: component.id, line: node.line }, 'unknown');
            warnings.push({ code: 'unknown_component_variant', message: 'Variant is computed or absent from the component descriptor', severity: 'warning', path: file, targetId: component.id });
          }
          if (node.localOverride) warnings.push({ code: 'local_component_override', message: 'Shared component has a local style override; use a named variant or specialization', severity: 'error', path: file, targetId: component.id });
        } else if (node.componentLabel) {
          add(artboard.id, file, 'detached', { componentId: node.componentLabel, variant: node.variant, line: node.line }, 'unknown', node.offset);
          warnings.push({ code: 'detached_component', message: 'Component label without a proven source import is a detached copy', severity: 'warning', path: file, targetId: node.componentLabel });
        }
      }
      for (const cssName of analysis.tokenNames) {
        const tokenPath = tokensByCss.get(cssName);
        add(artboard.id, file, 'token-reference', { tokenPath: tokenPath ?? cssName }, tokenPath ? 'verified' : 'unknown');
        if (!tokenPath) warnings.push({ code: 'unknown_token_usage', message: `Unknown token CSS variable ${cssName}`, severity: 'warning', path: file, targetId: artboard.id });
      }
    }
  }
  const unknown = usages.filter(usage => usage.confidence === 'unknown').length;
  return { contentRevision: input.contentRevision, usages, nodes, dependencies, warnings, tokenCatalog: input.tokens ?? [], coverage: { complete: unknown === 0 && warnings.length === 0, known: usages.length - unknown, unknown, warnings } };
}

export function findIndexedUsages(index: UsageIndex, query: { componentId?: string; variant?: string; tokenPath?: string; cursor?: string; limit?: number }): UsageResult {
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new DesignError('invalid_input', 'Usage page limit must be between 1 and 200');
  const fingerprint = createHash('sha256').update(JSON.stringify([index.contentRevision, query.componentId, query.variant, query.tokenPath])).digest('hex');
  let offset = 0;
  if (query.cursor) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      if (!Array.isArray(parsed) || parsed[0] !== fingerprint || !Number.isSafeInteger(parsed[1]) || parsed[1] < 0) throw new Error();
      offset = parsed[1];
    } catch { throw new DesignError('invalid_input', 'Usage cursor is invalid or belongs to another revision/query'); }
  }
  const tokenPaths = query.tokenPath ? dependentTokenPaths(query.tokenPath, index.tokenCatalog) : undefined;
  const filtered = index.usages.filter(usage => (!query.componentId || usage.componentId === query.componentId) && (!query.variant || usage.variant === query.variant) && (!tokenPaths || usage.tokenPath && tokenPaths.has(usage.tokenPath)));
  const usages = filtered.slice(offset, offset + limit);
  const nextCursor = offset + limit < filtered.length ? Buffer.from(JSON.stringify([fingerprint, offset + limit])).toString('base64url') : undefined;
  return { usages, contentRevision: index.contentRevision, coverage: index.coverage, ...(nextCursor ? { nextCursor } : {}) };
}
