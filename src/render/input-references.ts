import { cssCompiler } from '../project/compilers.js';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import { cssFragmentAttr, htmlFragmentAttr } from '../project/html-fragments.js';
import { DesignError } from '../contracts/common.js';
import { parseProjectScript, COMPONENT_LIBRARY } from '../project/component-library.js';
import { hashBytes } from '../project/paths.js';
import { resolveReferenceTarget } from '../project/module-resolution.js';
import type { FrameworkId } from '../contracts/render-adapters.js';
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

export interface InputSite extends InputReference {
 importKind?: 'esm' | 'require';
 generated?: true;
 lazy?: true;
}

export function scriptInputSites(source: string, owner: string): InputSite[] {
 const ts = loadTypeScript();
 const references: InputSite[] = [];
 const parsed = parseProjectScript(owner, source);
 let jsx = false;
 const literal = (node: ts.Node | undefined, kind: InputReference['kind'], importKind?: InputSite['importKind']): InputSite => {
  if (!node || !(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) throw new DesignError('unsupported_asset_reference', 'Computed dependencies require an explicit static reference', { path: owner });
  const site = { value: node.text, kind, ...(importKind && { importKind }) };
  references.push(site);
  return site;
 };
 const visit = (node: ts.Node): void => {
  jsx ||= ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && !typeOnlyDeclaration(node)) literal(node.moduleSpecifier, 'module', 'esm');
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
   literal(node.moduleReference.expression, 'module', 'require');
  }
  if (ts.isCallExpression(node)) {
   if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const site = literal(node.arguments[0], 'module', 'esm');
    site.lazy = true;
   }
   if (ts.isIdentifier(node.expression) && node.expression.text === 'require') literal(node.arguments[0], 'module', 'require');
   if (importMetaProperty(node.expression, 'glob') || importMetaProperty(node.expression, 'globEager')) throw new DesignError('unsupported_asset_reference', 'Glob dependencies are not supported in a controlled preview', { path: owner });
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments?.[1] && importMetaProperty(node.arguments[1], 'url')) literal(node.arguments[0], 'asset');
  ts.forEachChild(node, visit);
 };
 visit(parsed);
 if (jsx) references.push({ value: 'react/jsx-runtime', kind: 'module', importKind: 'esm', generated: true });
 return references;
}

const MAX_INPUT_REF_CACHE = 2_048;
const inputRefCache = new Map<string, readonly InputSite[]>();

export function clearInputReferencesCache(): void {
 inputRefCache.clear();
}

export const hasInputReferences = (path: string): boolean => /\.(?:css|[cm]?[jt]sx?|html?|svg)$/i.test(path);

export function inputReferences(owner: string, bytes: Uint8Array): InputReference[] {
 return inputSites(owner, bytes).flatMap(({ value, kind, generated }) => generated ? [] : [{ value, kind }]);
}

export function inputSites(owner: string, bytes: Uint8Array): InputSite[] {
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

function classicScriptAssets(source: string, owner: string): InputSite[] {
 // Vite reads literal dynamic imports in classic HTML scripts as browser assets.
 if (!/\bimport\s*\(/.test(source)) return [];
 const ts = loadTypeScript();
 const parsed = ts.createSourceFile(owner, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
 const references: InputSite[] = [];
 const visit = (node: ts.Node): void => {
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
   const target = node.arguments[0];
   if (!target || !ts.isStringLiteral(target)) throw new DesignError('unsupported_asset_reference', 'Classic scripts require a literal dynamic import', { path: owner });
   const literal = target.getText(parsed);
   if (literal.slice(1, -1) !== target.text || node.getText(parsed).slice('import'.length).trimStart() !== '(' + literal + ')') {
    throw new DesignError('unsupported_asset_reference', 'Classic script import cannot be rewritten by the pinned Vite HTML renderer', { path: owner });
   }
   references.push({ value: target.text, kind: 'asset' });
  }
  ts.forEachChild(node, visit);
 };
 visit(parsed);
 return references;
}

function computeInputReferences(owner: string, bytes: Uint8Array): InputSite[] {
 const source = new TextDecoder().decode(bytes);
 if (/\.css$/i.test(owner)) return cssReferences(source, owner);
 if (/\.[cm]?[jt]sx?$/i.test(owner)) return scriptInputSites(source, owner);
 if (!/\.(?:html?|svg)$/i.test(owner)) return [];
 const references: InputSite[] = [];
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
    else if (module) references.push(...scriptInputSites(content, owner));
    else if (!node.attrs.some(attribute => attribute.name === 'src' || attribute.name === 'vite-ignore')) {
     references.push(...classicScriptAssets(content, owner));
    }
   }
  }
  if ('childNodes' in node) node.childNodes.forEach(visit);
  if ('content' in node) visit(node.content);
 };
 visit(parse(source));
 return references;
}

export function resolveInputReference(owner: string, reference: InputReference, members: { has(path: string): boolean },
 componentDirs?: readonly string[], importSpecifier = COMPONENT_LIBRARY, framework: FrameworkId = 'html',
): string | undefined {
 const target = resolveReferenceTarget(owner, reference, members, { framework, componentDirs, importSpecifier }, 'discovery');
 return target.kind === 'snapshot' ? target.member : undefined;
}

/** The pinned Vite HTML compiler numbers inline requests within each document. */
export function htmlProxySites(owner: string, text: string): ReadonlyMap<string, readonly InputSite[]> {
 const proxies = new Map<string, readonly InputSite[]>();
 let index = -1;
 const walk = (node: DefaultTreeAdapterMap['node']): void => {
  if ('attrs' in node) {
   const attr = (name: string) => node.attrs.find(item => !item.prefix && item.name === name)?.value;
   const body = node.childNodes.findLast((child): child is DefaultTreeAdapterMap['textNode'] => child.nodeName === '#text');
   if (node.tagName === 'script' && attr('type') === 'module' && attr('vite-ignore') === undefined) {
    index++;
    if (!attr('src') && body) proxies.set(`?html-proxy&index=${index}.js`, scriptInputSites(body.value, owner));
   }
   const style = attr('style');
   if (style && (style.includes('url(') || style.includes('image-set('))) {
    proxies.set(`?html-proxy&inline-css&style-attr&index=${++index}.css`, cssReferences(`x{${style}}`, owner));
   }
   if (node.tagName === 'style' && body) proxies.set(`?html-proxy&inline-css&index=${++index}.css`, cssReferences(body.value, owner));
  }
  if ('content' in node) walk(node.content);
  if ('childNodes' in node) node.childNodes.forEach(walk);
 };
 walk(parse(text));
 return proxies;
}
