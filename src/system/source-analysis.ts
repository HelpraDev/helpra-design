import path from 'node:path';
import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { isExplicitComponentBarrel, parseProjectScript, checkComponentBarrel, COMPONENT_BARREL, COMPONENT_LIBRARY } from '../project/component-library.js';
import { isForbiddenSourcePath } from '../project/paths.js';
import { traceNamespaces } from './library-namespace.js';
import { runtimeExports, type ExportRange } from './source-exports.js';
import { resolveModuleMember } from '../project/module-resolution.js';
import type { SourceFiles } from './tokens.js';

export interface Namespace { path: string; members: Set<string> }
export interface ModuleBinding { local: string; imported: string; namespace?: Namespace }
export interface ModuleImport { specifier: string; bindings: ModuleBinding[]; dynamic: boolean; line: number }
export interface SourceNode { namespaceMember?: { path: string; name: string }; nodeId?: string; instanceId?: string; componentLabel?: string; variant?: string; tag: string; line?: number; offset: number; dynamicVariant: boolean; localOverride: boolean }
export interface ModuleAnalysis { explicitComponentBarrel?: boolean; imports: ModuleImport[]; exports: Map<string, ExportRange>; reexports: { specifier: string; exported: string; imported: string }[]; localExports: { exported: string; local: string }[]; tags: string[]; nodes: SourceNode[]; tokenNames: string[]; styleSelectors: string[]; dynamic: boolean; unknownLibraryUsage?: boolean }
function cssSelectors(text: string): string[] {
  const selectors: string[] = [];
  let start = 0;
  // Delimiters have the same meaning as the old [^{}] scan. A trailing span
  // without an opening brace must be visited once, not retried at every offset.
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character !== '{' && character !== '}') continue;
    if (character === '{' && index > start) {
      const selector = text.slice(start, index);
      if (!selector.trim().startsWith('@')) {
        for (const value of selector.split(',')) selectors.push(value.trim());
      }
    }
    start = index + 1;
  }
  return selectors;
}
const relativeUrl = (url: string): string => /^[./#]|^[a-z]+:/i.test(url) ? url : `./${url}`;

export function resolveModule(from: string, specifier: string, files: SourceFiles): string | undefined {
  if (specifier === COMPONENT_LIBRARY) return Object.hasOwn(files, COMPONENT_BARREL) ? COMPONENT_BARREL : undefined;
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) return undefined;
  const pathname = specifier.split(/[?#]/)[0] ?? '';
  const candidate = path.posix.normalize(pathname.startsWith('/') ? pathname.slice(1) : path.posix.join(path.posix.dirname(from), pathname));
  if (isForbiddenSourcePath(candidate)) return undefined;
  return resolveModuleMember(candidate, { has: file => Object.hasOwn(files, file) });
}

function htmlNodes(text: string, identifiers?: Map<ModuleBinding, ts.Identifier>): Pick<ModuleAnalysis, 'nodes' | 'imports' | 'styleSelectors' | 'dynamic' | 'unknownLibraryUsage'> {
  const document = parse(text, { sourceCodeLocationInfo: true });
  const nodes: SourceNode[] = [];
  const imports: ModuleImport[] = [];
  const styleSelectors: string[] = [];
  let dynamic = false;
  let unknownLibraryUsage = false;
  const visit = (node: DefaultTreeAdapterTypes.Node): void => {
    if ('tagName' in node) {
      const attrs = Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]));
      const line = node.sourceCodeLocation?.startLine;
      nodes.push({ tag: node.tagName, nodeId: attrs['data-design-id'], instanceId: attrs['data-design-instance'], componentLabel: attrs['data-component-id'], variant: attrs['data-component-variant'] ?? attrs.variant,
        ...(line ? { line } : {}), offset: node.sourceCodeLocation?.startOffset ?? nodes.length, dynamicVariant: false, localOverride: Boolean(attrs.style || attrs['data-local-override']) });
      if (node.tagName === 'style') for (const child of node.childNodes) if ('value' in child) styleSelectors.push(...cssSelectors(child.value));
      if (node.tagName === 'script') {
        const executable = !attrs.type || attrs.type === 'module' || /^(?:application|text)\/(?:java|ecma)script$/i.test(attrs.type);
        if (!executable) return;
        const classic = attrs.type !== 'module';
        if (classic) dynamic = true;
        if (attrs.src) imports.push({ specifier: relativeUrl(attrs.src), bindings: [], dynamic: false, line: line ?? 1 });
        else for (const child of node.childNodes) if ('value' in child) {
          const inline = analyzeSource('inline.js', child.value, identifiers);
          dynamic ||= inline.dynamic;
          unknownLibraryUsage ||= Boolean(inline.unknownLibraryUsage);
          for (const entry of inline.imports) imports.push({ ...entry, dynamic: classic || entry.dynamic, line: entry.line + (line ?? 1) - 1 });
        }
      }
      if (node.tagName === 'link' && attrs.rel === 'stylesheet' && attrs.href) imports.push({ specifier: relativeUrl(attrs.href), bindings: [], dynamic: false, line: line ?? 1 });
      if ('content' in node) visit(node.content);
    }
    if ('childNodes' in node) for (const child of node.childNodes) visit(child);
  };
  visit(document);
  return { nodes, imports, styleSelectors, dynamic, unknownLibraryUsage };
}

export function analyzeSource(file: string, text: string, identifiers?: Map<ModuleBinding, ts.Identifier>): ModuleAnalysis {
  const ts = loadTypeScript();
  const result: ModuleAnalysis = { imports: [], exports: new Map(), reexports: [], localExports: [], tags: [], nodes: [], tokenNames: [...new Set([...text.matchAll(/var\(\s*(--hd-[a-z0-9-]+)/g)].flatMap(match => match[1] ? [match[1]] : []))], styleSelectors: [], dynamic: false };
  if (/\.html?$/.test(file)) { Object.assign(result, htmlNodes(text, identifiers)); return result; }
  if (/\.css$/.test(file)) {
    const css = text.replace(/("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|\/\*[\s\S]*?(?:\*\/|$)/g,
      (match, quoted: string | undefined) => quoted ?? match.replace(/[^\r\n]/g, ' '));
    result.styleSelectors = cssSelectors(text);
    for (const match of css.matchAll(/@import\s+(?:(['"])([^'"]+)\1|url\(\s*(?:(['"])([^'"]+)\3|([^\s"'()]+))\s*\))|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gi)) {
      const url = match[2] ?? match[4] ?? match[5];
      if (url) result.imports.push({ specifier: relativeUrl(url), bindings: [], dynamic: false, line: text.slice(0, match.index).split('\n').length });
    }
    return result;
  }
  const source = parseProjectScript(file, text);
  if (file === COMPONENT_BARREL) result.explicitComponentBarrel = isExplicitComponentBarrel(source);
  result.exports = runtimeExports(source);
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const string = (node: ts.Node | undefined): string | undefined => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
  const bindingIdentifiers = identifiers ?? new Map<ModuleBinding, ts.Identifier>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const specifier = string(node.moduleSpecifier);
      if (specifier) {
        const bindings: ModuleImport['bindings'] = [];
        const clause = node.importClause;
        const bind = (name: ts.Identifier, imported: string): void => {
          const binding = { local: name.text, imported };
          bindings.push(binding);
          bindingIdentifiers.set(binding, name);
        };
        if (clause?.name) bind(clause.name, 'default');
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const item of clause.namedBindings.elements) {
          if (!item.isTypeOnly) bind(item.name, item.propertyName?.text ?? item.name.text);
        }
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bind(clause.namedBindings.name, '*');
        if (!clause?.isTypeOnly && (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings) || !clause.namedBindings.elements.length || bindings.length)) result.imports.push({ specifier, bindings, dynamic: false, line: lineOf(node) });
      }
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const specifier = string(node.moduleSpecifier);
      if (node.exportClause && ts.isNamedExports(node.exportClause)) for (const item of node.exportClause.elements) {
        if (item.isTypeOnly) continue;
        if (specifier) result.reexports.push({ specifier, exported: item.name.text, imported: item.propertyName?.text ?? item.name.text });
        else result.localExports.push({ exported: item.name.text, local: item.propertyName?.text ?? item.name.text });
      }
      else if (specifier && node.exportClause && ts.isNamespaceExport(node.exportClause)) result.reexports.push({ specifier, exported: node.exportClause.name.text, imported: '*' });
      else if (specifier && !node.exportClause) result.reexports.push({ specifier, exported: '*', imported: '*' });
      if (specifier && (!node.exportClause || !ts.isNamedExports(node.exportClause) || node.exportClause.elements.some(item => !item.isTypeOnly))) result.imports.push({ specifier, bindings: [], dynamic: false, line: lineOf(node) });
    }
    if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) result.localExports.push({ exported: 'default', local: node.expression.text });
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
        result.dynamic = true;
        result.imports.push({ specifier: string(node.arguments[0]) ?? '<computed>', bindings: [], dynamic: true, line: lineOf(node) });
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'define' && node.expression.expression.getText(source) === 'customElements') {
        const tag = string(node.arguments[0]);
        if (tag) result.tags.push(tag); else result.dynamic = true;
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.getText(source) === 'React.createElement') {
        const tag = string(node.arguments[0]);
        if (!tag) result.dynamic = true;
        else {
          const props = node.arguments[1];
          const attrs: Record<string, string | undefined> = {};
          let dynamicVariant = false;
          let localOverride = false;
          if (props && ts.isObjectLiteralExpression(props)) for (const prop of props.properties) {
            if (ts.isSpreadAssignment(prop)) { result.dynamic = true; continue; }
            if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
            const name = string(prop.name) ?? prop.name.getText(source);
            const value = ts.isPropertyAssignment(prop) ? string(prop.initializer) : undefined;
            attrs[name] = value;
            if (['variant', 'data-component-variant'].includes(name)) dynamicVariant = value === undefined;
            if (name === 'style' || name === 'data-local-override') localOverride = true;
          }
          result.nodes.push({ tag, nodeId: attrs['data-design-id'], instanceId: attrs['data-design-instance'], componentLabel: attrs['data-component-id'], variant: attrs['data-component-variant'] ?? attrs.variant, line: lineOf(node), offset: node.getStart(source), dynamicVariant, localOverride });
        }
      }
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const attrs: Record<string, string | undefined> = {};
      let dynamicVariant = false;
      let hasStyle = false;
      for (const attr of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) {
          result.dynamic = true;
          dynamicVariant = true;
          delete attrs.variant;
          delete attrs['data-component-variant'];
          continue;
        }
        const name = attr.name.getText(source);
        if (name === 'style' || name === 'data-local-override') hasStyle = true;
        let value = string(attr.initializer);
        if (attr.initializer && ts.isJsxExpression(attr.initializer)) value = string(attr.initializer.expression);
        if (['variant', 'data-component-variant'].includes(name)) dynamicVariant = value === undefined;
        attrs[name] = value;
      }
      result.nodes.push({ tag: node.tagName.getText(source), nodeId: attrs['data-design-id'], instanceId: attrs['data-design-instance'], componentLabel: attrs['data-component-id'], variant: attrs['data-component-variant'] ?? attrs.variant, line: lineOf(node), offset: node.getStart(source), dynamicVariant, localOverride: hasStyle });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!identifiers) traceNamespaces(result, bindingIdentifiers, (specifier, imported) => specifier === COMPONENT_LIBRARY && imported === '*' ? COMPONENT_BARREL : undefined);
  return result;
}

/** A named import may itself refer to a namespace exported by an intermediate module. */
export function selectedExports(dependency: ModuleImport, path: string): { path: string; name: string }[] {
  return dependency.bindings.flatMap(({ imported, namespace }) => namespace
    ? Array.from(namespace.members, name => ({ path: namespace.path, name }))
    : imported === '*' ? [] : [{ path, name: imported }]);
}

export function moduleClosure(entrypoint: string, files: SourceFiles, analyses: ReadonlyMap<string, ModuleAnalysis>): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const analysis = analyses.get(file);
    for (const dependency of analysis?.imports ?? []) {
      if (dependency.dynamic) continue;
      const resolved = resolveModule(file, dependency.specifier, files);
      if (!resolved) continue;
      const selections = selectedExports(dependency, resolved);
      if (resolved !== COMPONENT_BARREL || !analyses.get(resolved)?.explicitComponentBarrel) {
        visit(resolved);
      } else {
        // A public barrel forwards definitions. Only visit the ones selected by this artboard.
        seen.add(resolved);
        for (const edge of analysis?.reexports ?? []) if (edge.specifier === dependency.specifier) {
          if (edge.exported === '*') {
            for (const item of analyses.get(resolved)?.reexports ?? []) selections.push({ path: resolved, name: item.exported });
          } else if (edge.imported !== '*') selections.push({ path: resolved, name: edge.imported });
        }
      }
      for (const selection of selections) {
        const target = resolveExport(selection.path, selection.name, files, analyses, seen);
        if (target && target.name !== '*') visit(target.path);
      }
    }
  };
  visit(entrypoint);
  return [...seen];
}

/** Resolve explicit export edges, never infer a re-export from an ordinary transitive import. */
export function resolveExport(file: string, name: string, files: SourceFiles, analyses: ReadonlyMap<string, ModuleAnalysis>, barrels?: Set<string>, seen = new Set<string>()): { path: string; name: string } | undefined {
  const analysis = analyses.get(file);
  if (!analysis) return undefined;
  if (name === '*') return /\.[cm]?[jt]sx?$/.test(file) ? { path: file, name } : undefined;
  const key = JSON.stringify([file, name]);
  if (seen.has(key)) return undefined;
  const next = new Set([...seen, key]);
  const forward = (specifier: string, imported: string) => {
    barrels?.add(file);
    const target = resolveModule(file, specifier, files);
    return target ? resolveExport(target, imported, files, analyses, barrels, next) : undefined;
  };
  for (const exported of analysis.localExports) if (exported.exported === name) {
    for (const edge of analysis.imports) for (const binding of edge.bindings) {
      if (binding.local === exported.local) return forward(edge.specifier, binding.imported);
    }
  }
  const explicit = analysis.reexports.find(edge => edge.exported === name);
  if (explicit) return forward(explicit.specifier, explicit.imported);
  if (analysis.exports.has(name)) return { path: file, name };
  if (name === 'default') return undefined;
  let selected: { path: string; name: string } | undefined;
  for (const edge of analysis.reexports) if (edge.exported === '*') {
    const target = forward(edge.specifier, name);
    if (!target) continue;
    if (selected && (selected.path !== target.path || selected.name !== target.name)) return undefined;
    selected = target;
  }
  return selected;
}

export function analyzeFiles(files: SourceFiles): Map<string, ModuleAnalysis> {
  const identifiers = new Map<ModuleBinding, ts.Identifier>();
  const analyses = new Map(Object.entries(files).filter(([file]) => /\.(?:[cm]?[jt]sx?|html?|css)$/.test(file)).map(([file, content]) => [file, analyzeSource(file, content, identifiers)] as const));
  const barrel = files[COMPONENT_BARREL];
  if (barrel !== undefined && !analyses.get(COMPONENT_BARREL)?.explicitComponentBarrel && [...analyses.values()].some(analysis => analysis.imports.some(edge => edge.specifier === COMPONENT_LIBRARY))) checkComponentBarrel(barrel);
  for (const [file, analysis] of analyses) {
    traceNamespaces(analysis, identifiers, (specifier, imported) => {
      const module = resolveModule(file, specifier, files);
      const target = module && resolveExport(module, imported, files, analyses);
      return target && target.name === '*' ? target.path : undefined;
    });
  }
  return analyses;
}
