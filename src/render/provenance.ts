import { parse, type DefaultTreeAdapterMap } from 'parse5';
import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import type { Diagnostic } from '../contracts/common.js';
import { hashBytes } from '../project/paths.js';

const MAX_REPLAY_LIMITATION_CACHE = 2_048;
const fileLimitationCache = new Map<string, boolean>();

export function clearReplayLimitationsCache(): void {
 fileLimitationCache.clear();
}

function hasUncontrolledScript(code: string, owner: string): boolean {
 const ts = loadTypeScript();
 const source = ts.createSourceFile(owner, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
 let uncontrolled = false;
 const visit = (node: ts.Node): void => {
  if (uncontrolled) return;
  if (ts.isCallExpression(node) && /^(?:(?:window\.)?(?:requestAnimationFrame|setInterval)|(?:window\.)?Date|Math\.random|Date\.now|performance\.now)$/.test(node.expression.getText(source))) {
   uncontrolled = true;
   return;
  }
  if (ts.isNewExpression(node) && node.expression.getText(source) === 'Date') {
   uncontrolled = true;
   return;
  }
  ts.forEachChild(node, visit);
 };
 visit(source);
 return uncontrolled;
}

function fileHasReplayLimitation(owner: string, bytes: Uint8Array): boolean {
 const text = new TextDecoder().decode(bytes);
 if (/\.[cm]?[jt]sx?$/i.test(owner)) return hasUncontrolledScript(text, owner);
 if (/\.html?$/i.test(owner)) {
  let uncontrolled = false;
  const visit = (node: DefaultTreeAdapterMap['node']): void => {
   if (uncontrolled) return;
   if ('tagName' in node && node.tagName === 'canvas') { uncontrolled = true; return; }
   if ('tagName' in node && node.tagName === 'script') {
    const code = node.childNodes.filter((child): child is DefaultTreeAdapterMap['textNode'] => child.nodeName === '#text').map((child) => child.value).join('');
    if (hasUncontrolledScript(code, owner)) { uncontrolled = true; return; }
   }
   if ('childNodes' in node) node.childNodes.forEach(visit);
  };
  visit(parse(text));
  return uncontrolled;
 }
 return false;
}

/** Conservative source diagnostics supplement live animation/readiness checks; they do not prove arbitrary JS deterministic. */
export function replayLimitations(inputs: ReadonlyMap<string, Uint8Array>): Diagnostic[] {
 const paths = new Set<string>();
 for (const [owner, bytes] of inputs) {
  if (!/\.(?:[cm]?[jt]sx?|html?)$/i.test(owner)) continue;
  const cacheKey = `${owner}\0${hashBytes(bytes)}`;
  let limited = fileLimitationCache.get(cacheKey);
  if (limited !== undefined) {
   fileLimitationCache.delete(cacheKey);
   fileLimitationCache.set(cacheKey, limited);
  } else {
   limited = fileHasReplayLimitation(owner, bytes);
   fileLimitationCache.set(cacheKey, limited);
   if (fileLimitationCache.size > MAX_REPLAY_LIMITATION_CACHE) {
    const oldest = fileLimitationCache.keys().next();
    if (!oldest.done) fileLimitationCache.delete(oldest.value);
   }
  }
  if (limited) paths.add(owner);
 }
 return [...paths].sort().map((path) => ({ code: 'scripted_replay_uncontrolled', severity: 'warning', path, message: 'Source uses a runtime clock, random state, repeating timer or canvas; scenario replay is not certified deterministic.' }));
}
