import { parse, type DefaultTreeAdapterMap } from 'parse5';
import ts from 'typescript';
import type { Diagnostic } from '../contracts/common.js';

/** Conservative source diagnostics supplement live animation/readiness checks; they do not prove arbitrary JS deterministic. */
export function replayLimitations(inputs: ReadonlyMap<string, Uint8Array>): Diagnostic[] {
 const paths = new Set<string>();
 const script = (code: string, owner: string): void => {
  const source = ts.createSourceFile(owner, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (node: ts.Node): void => {
   if (ts.isCallExpression(node) && /^(?:(?:window\.)?(?:requestAnimationFrame|setInterval)|(?:window\.)?Date|Math\.random|Date\.now|performance\.now)$/.test(node.expression.getText(source))) paths.add(owner);
   if (ts.isNewExpression(node) && node.expression.getText(source) === 'Date') paths.add(owner);
   ts.forEachChild(node, visit);
  }; visit(source);
 };
 for (const [owner, bytes] of inputs) {
  const text = new TextDecoder().decode(bytes);
  if (/\.[cm]?[jt]sx?$/i.test(owner)) script(text, owner);
  else if (/\.html?$/i.test(owner)) {
   const visit = (node: DefaultTreeAdapterMap['node']): void => {
    if ('tagName' in node && node.tagName === 'canvas') paths.add(owner);
    if ('tagName' in node && node.tagName === 'script') script(node.childNodes.filter((child): child is DefaultTreeAdapterMap['textNode'] => child.nodeName === '#text').map((child) => child.value).join(''), owner);
    if ('childNodes' in node) node.childNodes.forEach(visit);
   }; visit(parse(text));
  }
 }
 return [...paths].sort().map((path) => ({ code: 'scripted_replay_uncontrolled', severity: 'warning', path, message: 'Source uses a runtime clock, random state, repeating timer or canvas; scenario replay is not certified deterministic.' }));
}
