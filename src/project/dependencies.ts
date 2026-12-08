import { cssFragmentAttr, htmlFragmentAttr } from './html-fragments.js';
import { resolveComponentAlias } from './component-aliases.js';
import type { FileCache } from './file-cache.js';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';
import path from 'node:path';
import type ts from 'typescript';
import { loadTypeScript } from './compilers.js';
import {parse,type DefaultTreeAdapterTypes} from 'parse5';
import { lstat } from 'node:fs/promises';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { parseProjectScript, checkComponentBarrel, COMPONENT_BARREL, COMPONENT_LIBRARY } from './component-library.js';
import { localDependencyCandidates } from './module-resolution.js';
import { isMissing, readProjectBytes, readProjectFile, resolveProjectPath } from './paths.js';
import { markLiveTraceConflict, recordLiveTraceDir, recordLiveTraceFile, type LiveScanTrace } from './live-cache-verify.js';

const dependencyCacheKey = {};

/** Conservative local dependency collection; dynamic/computed dependencies stay incomplete. */
export async function collectLocalDependencies(root: string, initial: string[], budget?: ProjectReadBudget, inventoryWarnings?: Diagnostic[], designSystemRoot?: string, cache?: FileCache, componentDirs?: readonly string[], generatedCss?: string, trace?: LiveScanTrace): Promise<string[]> {
  const files = new Set(initial);
  const pending = [...initial];
  const resolutions = new Map<string, Promise<string | undefined>>();
  let usesLibrary = false;
  const traceNowNs = trace ? BigInt(Date.now()) * 1_000_000n : 0n;
  const readDependencies = async (relative: string) => {
    budget?.nodes();
    if (!/\.(?:html?|svg|css|[cm]?[jt]sx?)$/.test(relative)) return;
    const parsed = await readProjectFile(root, relative, {
      designSystemRoot, budget, fileAdmission: relative === generatedCss ? 'generated-stylesheet' : undefined,
      memo: cache && inventoryWarnings && { cache, key: dependencyCacheKey },
      onStat: trace
        ? (filename, stat) => recordLiveTraceFile(trace, 'derived', traceNowNs, filename, stat)
        : undefined,
    }, bytes => collectReferences(relative, bytes.toString('utf8'), budget, inventoryWarnings !== undefined));
    const dependencies = [];
    for (const item of parsed.references) {
      const alias = resolveComponentAlias(item, componentDirs);
      const reference = alias ? '/' + alias : item;
      budget?.nodes();
      if (/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/|#)/.test(reference)) continue;
      const withoutQuery = reference.split(/[?#]/)[0]; if (!withoutQuery) continue;
      let decoded: string; try { decoded = decodeURIComponent(withoutQuery); } catch { throw new DesignError('invalid_input', 'Malformed local dependency path', { path: relative }); }
      const candidate = path.posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : path.posix.join(path.posix.dirname(relative), decoded));
      let resolution = resolutions.get(candidate);
      if (!resolution) {
        resolution = resolveDependency(root, localDependencyCandidates(candidate), budget, designSystemRoot, trace, traceNowNs);
        // Budgeted callers account for each resolution. Local scans share identical
        // lookups within this inventory, and verify every resulting member again.
        if (!budget) resolutions.set(candidate, resolution);
      }
      const resolved = await resolution;
      if (!resolved) {
        throw new DesignError('missing_reference', 'Local source dependency is missing', { path: relative, dependency: candidate });
      }
      dependencies.push(resolved);
    }
    return { usesLibrary: parsed.usesLibrary, warnings: parsed.warnings.map(warning => ({ ...warning, path: relative })), dependencies };
  };
  const width = budget ? 1 : 8;
  while (pending.length) {
    const batch = pending.splice(-width).reverse();
    for (const result of await Promise.all(batch.map(readDependencies))) {
      if (!result) continue;
      usesLibrary ||= result.usesLibrary;
      inventoryWarnings?.push(...result.warnings);
      for (const resolved of result.dependencies) {
        if (!files.has(resolved)) { files.add(resolved); pending.push(resolved); }
      }
    }
    if (files.size > 20000) throw new DesignError('invalid_input', 'Project dependency file limit exceeded');
  }
  if (usesLibrary) {
    const barrelBytes = trace
      ? await readProjectFile(root, COMPONENT_BARREL, {
          budget,
          designSystemRoot,
          onStat: (filename, stat) => recordLiveTraceFile(trace, 'derived', traceNowNs, filename, stat),
        }, bytes => bytes)
      : await readProjectBytes(root, COMPONENT_BARREL, false, undefined, budget, designSystemRoot);
    checkComponentBarrel(barrelBytes.toString('utf8'), budget);
  }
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

async function resolveDependency(root: string, candidates: string[], budget?: ProjectReadBudget, designSystemRoot?: string, trace?: LiveScanTrace, traceNowNs = 0n): Promise<string | undefined> {
  let caseMismatch: DesignError | undefined;
  for (const relative of candidates) {
    let filename: string | undefined;
    try {
      filename = await resolveProjectPath(root, relative, { budget, designSystemRoot });
      const stat = await lstat(filename, { bigint: true });
      if (stat.isFile()) return relative;
      if (trace) {
        if (stat.isDirectory()) recordLiveTraceDir(trace, traceNowNs, filename, stat);
        else markLiveTraceConflict(trace);
      }
    } catch (error) {
      // A case-insensitive disk can find a different file before a valid extension substitution.
      if (error instanceof DesignError && error.code === 'source_conflict') {
        if (trace) markLiveTraceConflict(trace);
        caseMismatch ??= error;
      } else if (isMissing(error)) {
        if (trace && filename) trace.visitedMissing.add(filename);
      } else {
        throw error;
      }
    }
  }
  if (caseMismatch) throw caseMismatch;
  return undefined;
}

function scriptReferences(relative: string, source: string, budget?: ProjectReadBudget, inventoryWarnings?: Diagnostic[]): string[] {
  const ts = loadTypeScript();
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
