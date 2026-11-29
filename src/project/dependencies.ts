import { cssFragmentAttr, htmlFragmentAttr } from './html-fragments.js';
import { resolveComponentAlias } from './component-aliases.js';
import type { FileCache } from './file-cache.js';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';
import path from 'node:path';
import ts from 'typescript';
import {parse,type DefaultTreeAdapterTypes} from 'parse5';
import { lstat } from 'node:fs/promises';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { parseProjectScript, checkComponentBarrel, COMPONENT_BARREL, COMPONENT_LIBRARY } from './component-library.js';
import { directModuleCandidates, moduleIndexCandidates } from './module-resolution.js';
import { isMissing, readProjectBytes, readProjectFile, resolveProjectPath } from './paths.js';

const dependencyCacheKey = {};

/** Conservative local dependency collection; dynamic/computed dependencies stay incomplete. */
export async function collectLocalDependencies(root: string, initial: string[], budget?: ProjectReadBudget, inventoryWarnings?: Diagnostic[], designSystemRoot?: string, cache?: FileCache, componentDirs?: readonly string[], generatedCss?: string): Promise<string[]> {
  const files = new Set(initial);
  const pending = [...initial];
  let usesLibrary = false;
  while (pending.length) {
    budget?.nodes();
    const relative = pending.pop();
    if (!relative || !/\.(?:html?|svg|css|[cm]?[jt]sx?)$/.test(relative)) continue;
    const parsed = await readProjectFile(root, relative, {
      designSystemRoot, budget, fileAdmission: relative === generatedCss ? 'generated-stylesheet' : undefined,
      memo: cache && inventoryWarnings && { cache, key: dependencyCacheKey },
    }, bytes => collectReferences(relative, bytes.toString('utf8'), budget, inventoryWarnings !== undefined));
    if (parsed.usesLibrary) usesLibrary = true;
    inventoryWarnings?.push(...parsed.warnings.map(warning => ({ ...warning, path: relative })));
    const { references } = parsed;
    for (const item of references) {
      const alias = resolveComponentAlias(item, componentDirs);
      const reference = alias ? '/' + alias : item;
      budget?.nodes();
      if (/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/|#)/.test(reference)) continue;
      const withoutQuery = reference.split(/[?#]/)[0]; if (!withoutQuery) continue;
      let decoded: string; try { decoded = decodeURIComponent(withoutQuery); } catch { throw new DesignError('invalid_input', 'Malformed local dependency path', { path: relative }); }
      const candidate = path.posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : path.posix.join(path.posix.dirname(relative), decoded));
      const candidates = candidate === COMPONENT_BARREL ? [COMPONENT_BARREL]
        : [...directModuleCandidates(candidate), candidate + '.css', ...moduleIndexCandidates(candidate)];
      const resolved = await resolveDependency(root, candidates, budget, designSystemRoot);
      if (!resolved) {
        throw new DesignError('missing_reference', 'Local source dependency is missing', { path: relative, dependency: candidate });
      }
      if (!files.has(resolved)) { files.add(resolved); pending.push(resolved); }
    }
    if (files.size > 20000) throw new DesignError('invalid_input', 'Project dependency file limit exceeded');
  }
  if (usesLibrary) checkComponentBarrel((await readProjectBytes(root, COMPONENT_BARREL, false, undefined, budget, designSystemRoot)).toString('utf8'), budget);
  return [...files].sort();
}
function collectReferences(relative: string, source: string, budget: ProjectReadBudget | undefined, tolerateSyntax: boolean) {
  let usesLibrary = false;
  const warnings: Diagnostic[] = [];
  const references: string[] = [];
  const addModules = (owner: string, text: string): void => {
    for (const specifier of scriptReferences(owner, text, budget, tolerateSyntax ? warnings : undefined)) {
      if (specifier === COMPONENT_LIBRARY) {
        usesLibrary = true;
        references.push('/' + COMPONENT_BARREL);
      } else if (specifier.startsWith(COMPONENT_LIBRARY + '/')) {
        throw new DesignError('unresolved_dependency', 'Only the public shared library entry is supported', { path: relative });
      } else if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('@project-components/')) references.push(specifier);
    }
  };
  if (/\.[cm]?[jt]sx?$/.test(relative)) addModules(relative, source);
  if (/\.(?:html?|svg)$/.test(relative)) {
    const visit=(node:DefaultTreeAdapterTypes.Node, depth = 0):void=>{
      budget?.nodes(1, depth);
      if('tagName' in node){
        for(const attribute of node.attrs){
          if(attribute.name==='href'&&['a','area'].includes(node.tagName))continue;
          if(['src','href','poster',cssFragmentAttr,htmlFragmentAttr].includes(attribute.name))references.push(attribute.value);
          if(attribute.name==='style')references.push(...styleReferences(attribute.value));
          if(attribute.name==='srcset'&&!attribute.value.includes('data:'))for(const entry of attribute.value.split(',')){const reference=entry.trim().split(/\s+/)[0];if(reference)references.push(reference);}
        }
        if(node.tagName==='style')references.push(...styleReferences(node.childNodes.filter((child):child is DefaultTreeAdapterTypes.TextNode=>'value' in child).map(child=>child.value).join('')));
      }
      if ('tagName' in node && node.tagName==='script' && node.attrs.some(attr=>attr.name==='type'&&attr.value==='module') && !node.attrs.some(attr=>attr.name==='src')) {
        addModules(relative, node.childNodes.filter((child):child is DefaultTreeAdapterTypes.TextNode=>'value' in child).map(child=>child.value).join(''));
      }
      if ('childNodes' in node) for(const child of node.childNodes) visit(child, depth + 1);
      if ('content' in node) visit(node.content, depth + 1);
    };
    const collect = () => visit(parse(source));
    if (budget) budget.parseSource(source, collect); else collect();
  }
  if (/\.css$/.test(relative)) {
    const collect = () => styleReferences(source, budget);
    for (const reference of budget ? budget.runSync(collect) : collect()) references.push(reference);
  }
  return { references, usesLibrary, warnings };
}

async function resolveDependency(root: string, candidates: string[], budget?: ProjectReadBudget, designSystemRoot?: string): Promise<string | undefined> {
  let caseMismatch: DesignError | undefined;
  for (const relative of candidates) {
    try {
      const filename = await resolveProjectPath(root, relative, { budget, designSystemRoot });
      if ((await lstat(filename)).isFile()) return relative;
    } catch (error) {
      // A case-insensitive disk can find a different file before a valid extension substitution.
      if (error instanceof DesignError && error.code === 'source_conflict') caseMismatch ??= error;
      else if (!isMissing(error)) throw error;
    }
  }
  if (caseMismatch) throw caseMismatch;
  return undefined;
}

function scriptReferences(relative: string, source: string, budget?: ProjectReadBudget, inventoryWarnings?: Diagnostic[]): string[] {
  const references: string[] = [];
  const file = parseProjectScript(relative, source, inventoryWarnings, budget);
  const visit=(node:ts.Node, depth = 0):void=>{
    budget?.nodes(1, depth);
    if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier)) references.push(node.moduleSpecifier.text);
    if(ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||(ts.isIdentifier(node.expression)&&node.expression.text==='require'))){const argument=node.arguments[0];if(argument&&ts.isStringLiteral(argument))references.push(argument.text);}
    ts.forEachChild(node,child => visit(child, depth + 1));
  };visit(file);return references;
}

function styleReferences(source: string, budget?: ProjectReadBudget): string[] {
  const references: string[] = [];
  for (const pattern of [/url\(\s*(['"]?)(.*?)\1\s*\)/gi, /@import\s+(['"])(.*?)\1/gi]) {
    for (const match of source.matchAll(pattern)) {
      budget?.nodes();
      if (match[2]) references.push(match[2]);
    }
  }
  return references;
}
