import { resolveComponentAlias } from '../project/component-aliases.js';
import path from 'node:path';
import { cssCompiler } from '../project/compilers.js';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import { cssFragmentAttr, htmlFragmentAttr } from '../project/html-fragments.js';
import { DesignError } from '../contracts/common.js';
import { parseProjectScript, COMPONENT_BARREL, COMPONENT_LIBRARY } from '../project/component-library.js';
import { hashBytes, isForbiddenSourcePath } from '../project/paths.js';
import { resolveModuleMember } from '../project/module-resolution.js';
import { CONTROLLED_MODULES } from './module-policy.constants.js';
import type { InputReference } from './input-references.types.js';

function cssReferences(source: string, owner: string): InputReference[] {
 const references: InputReference[] = [];
 const result = cssCompiler().transform({ filename: owner, code: Buffer.from(source), analyzeDependencies: true, errorRecovery: false, cssModules: /\.module\.css$/i.test(owner) });
 const add = (value: string): void => { references.push({ value, kind: 'asset' }); };
 for (const exported of Object.values(result.exports ?? {})) for (const reference of exported.composes) if (reference.type === 'dependency') add(reference.specifier);
 for (const reference of Object.values(result.references ?? {})) if (reference.type === 'dependency') add(reference.specifier);
 for (const dependency of result.dependencies ?? []) {
  if (dependency.type === 'import' && /^(?:data:|blob:)/i.test(dependency.url)) throw new DesignError('unsupported_asset_reference', 'Inline stylesheet imports are not supported');
  if (dependency.type === 'import') references.push({ value: dependency.url, kind: 'stylesheet' });
  else if (dependency.type === 'url') add(dependency.url);
 }
 return references;
}

function importMetaProperty(node: ts.Node, name: string): boolean {
 const ts = loadTypeScript();
 return ts.isPropertyAccessExpression(node) && node.name.text === name && ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && node.expression.name.text === 'meta';
}

function typeOnlyDeclaration(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
 const ts = loadTypeScript();
 if (ts.isExportDeclaration(node)) return node.isTypeOnly || Boolean(node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length && node.exportClause.elements.every((element) => element.isTypeOnly));
 const clause = node.importClause;
 if (!clause) return false;
 const bindings = clause.namedBindings;
 return clause.isTypeOnly || Boolean(!clause.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length && bindings.elements.every((element) => element.isTypeOnly));
}

function scriptReferences(source: string, owner: string): InputReference[] {
 const ts = loadTypeScript();
 const references: InputReference[] = [];
 const parsed = parseProjectScript(owner, source);
 const literal = (node: ts.Node | undefined, kind: InputReference['kind']): void => {
  if (!node || !(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) throw new DesignError('unsupported_asset_reference', 'Computed dependencies require an explicit static reference', { path: owner });
  references.push({ value: node.text, kind });
 };
 const visit = (node: ts.Node): void => {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && !typeOnlyDeclaration(node)) literal(node.moduleSpecifier, 'module');
  if (ts.isCallExpression(node)) {
   if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) literal(node.arguments[0], 'module');
   if (importMetaProperty(node.expression, 'glob') || importMetaProperty(node.expression, 'globEager')) throw new DesignError('unsupported_asset_reference', 'Glob dependencies are not supported in a controlled preview', { path: owner });
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments?.[1] && importMetaProperty(node.arguments[1], 'url')) literal(node.arguments[0], 'asset');
  ts.forEachChild(node, visit);
 };
 visit(parsed);
 return references;
}

const MAX_INPUT_REF_CACHE = 2_048;
const inputRefCache = new Map<string, readonly InputReference[]>();

export function clearInputReferencesCache(): void {
 inputRefCache.clear();
}

export const hasInputReferences = (path: string): boolean => /\.(?:css|[cm]?[jt]sx?|html?|svg)$/i.test(path);

export function inputReferences(owner: string, bytes: Uint8Array): InputReference[] {
 if (!hasInputReferences(owner)) return [];
 const cacheKey = `${owner}\0${bytes.byteLength}\0${hashBytes(bytes)}`;
 const cached = inputRefCache.get(cacheKey);
 if (cached) {
  inputRefCache.delete(cacheKey);
  inputRefCache.set(cacheKey, cached);
  return cached.map((item) => ({ ...item }));
 }
 const result = computeInputReferences(owner, bytes);
 inputRefCache.set(cacheKey, result.map((item) => Object.freeze({ ...item })));
 if (inputRefCache.size > MAX_INPUT_REF_CACHE) {
  const oldest = inputRefCache.keys().next();
  if (!oldest.done) inputRefCache.delete(oldest.value);
 }
 return result;
}

export function resolveRenderDependency(owner: string, reference: InputReference, members: { has(path: string): boolean },
 componentDirs?: readonly string[], importSpecifier?: string): string | undefined {
 const dependency = resolveInputReference(owner, reference, members, componentDirs, importSpecifier);
 if (reference.kind === 'fragment' && (!dependency || !componentDirs?.some(dir => dependency.startsWith(dir + '/')))) {
  throw new DesignError('forbidden_path', 'HTML fragments must be inside a registered project component directory', { path: owner });
 }
 return dependency;
}

function computeInputReferences(owner: string, bytes: Uint8Array): InputReference[] {
 const source = new TextDecoder().decode(bytes);
 if (/\.css$/i.test(owner)) return cssReferences(source, owner);
 if (/\.[cm]?[jt]sx?$/i.test(owner)) return scriptReferences(source, owner);
 if (!/\.(?:html?|svg)$/i.test(owner)) return [];
 const references: InputReference[] = [];
 const add = (value: string, kind: InputReference['kind'] = 'asset'): void => { references.push({ value, kind }); };
 const visit = (node: DefaultTreeAdapterMap['node']): void => {
  if ('attrs' in node) {
   const module = node.tagName === 'script' && node.attrs.some((attribute) => attribute.name === 'type' && attribute.value === 'module');
   const metaAsset = node.tagName === 'meta' && node.attrs.some((attribute) => ['name', 'property'].includes(attribute.name) && /^(?:twitter:image|og:(?:image(?::url|:secure_url)?|audio(?::secure_url)?|video(?::secure_url)?)|msapplication-(?:tileimage|square70x70logo|square150x150logo|wide310x150logo|square310x310logo|config))$/i.test(attribute.value.trim()));
   for (const attribute of node.attrs) {
    if ([htmlFragmentAttr, cssFragmentAttr].includes(attribute.name)) add(attribute.value, 'fragment');
    else if (metaAsset && attribute.name === 'content') add(attribute.value);
    else if (['src', 'href', 'poster', 'data', 'xlink:href'].includes(attribute.name) && !['a', 'area', 'base', 'form'].includes(node.tagName)) add(attribute.value, module && attribute.name === 'src' ? 'module' : 'asset');
    else if (['srcset', 'imagesrcset'].includes(attribute.name)) {
     if (/data:/i.test(attribute.value)) throw new DesignError('unsupported_asset_reference', 'Inline data srcset is not supported; use src instead');
     for (const candidate of attribute.value.split(',')) add(candidate.trim().split(/\s+/)[0] ?? '');
    } else if (attribute.name === 'style') references.push(...cssReferences(`x{${attribute.value}}`, owner));
   }
   if (node.tagName === 'base') throw new DesignError('unsupported_asset_reference', 'Base URL elements are not supported in a controlled preview');
   if (node.tagName === 'style' || node.tagName === 'script') {
    const content = node.childNodes.filter((child): child is DefaultTreeAdapterMap['textNode'] => child.nodeName === '#text').map((child) => child.value).join('');
    if (node.tagName === 'style') references.push(...cssReferences(content, owner));
    else if (module) references.push(...scriptReferences(content, owner));
   }
  }
  if ('childNodes' in node) node.childNodes.forEach(visit);
  if ('content' in node) visit(node.content);
 };
 visit(parse(source));
 return references;
}

export function resolveInputReference(owner: string, reference: InputReference, members: { has(path: string): boolean }, componentDirs?: readonly string[], importSpecifier = COMPONENT_LIBRARY): string | undefined {
 let value = reference.value;
 if (reference.kind === 'module') {
  if (CONTROLLED_MODULES.has(value)) return undefined;
  if (value === importSpecifier || value === COMPONENT_LIBRARY) {
   if (members.has(COMPONENT_BARREL)) return COMPONENT_BARREL;
   throw new DesignError('missing_reference', 'Shared library entry is missing from the immutable snapshot', { path: COMPONENT_BARREL });
  }
  const alias = resolveComponentAlias(value, componentDirs);
  if (alias) value = '/' + alias;
  if (!value.startsWith('.') && !value.startsWith('/')) throw new DesignError('unresolved_dependency', 'Module is not in the controlled renderer', { path: owner, dependency: value });
 }
 try { for (let count = 0; count < 3; count++) value = decodeURIComponent(value); }
 catch { throw new DesignError('forbidden_path', 'Invalid asset URL encoding'); }
 if (reference.kind !== 'module' && (!value || value.startsWith('#') || /^(?:data:|blob:|https?:|\/\/)/i.test(value))) return undefined;
 if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.includes('\\') || Array.from(value).some((character) => character.charCodeAt(0) < 32)) throw new DesignError('forbidden_path', 'Host asset URL is not supported');
 const pathname = value.split(/[?#]/)[0] ?? '';
 const resolved = path.posix.normalize(value.startsWith('/') ? pathname.slice(1) : path.posix.join(path.posix.dirname(owner), pathname));
 if (resolved === '..' || resolved.startsWith('../') || isForbiddenSourcePath(resolved)) throw new DesignError('path_outside_root', 'Asset reference escapes immutable source inputs');
 const match = reference.kind === 'module' ? resolveModuleMember(resolved, members) : members.has(resolved) ? resolved : undefined;
 if (!match) throw new DesignError('missing_reference', 'Referenced dependency is not part of the immutable snapshot', { path: owner, dependency: resolved });
 return match;
}
