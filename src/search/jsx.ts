import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import { parseScript } from '../project/parse-script.js';
import { parseFragment } from 'parse5';
import { excludedTag } from './html.js';
import type { SearchBudget } from './budget.js';
import type { ParsedSource, SourceNode } from './source.js';

// JSX character references use markup syntax; string expressions are JS literals.
function decodeMarkup(text: string): string {
 if (!text.includes('&')) return text;
 const fragment = parseFragment(text.replaceAll('<', '&lt;'));
 return fragment.childNodes.map(n => 'value' in n ? n.value : '').join('');
}
function literal(node?: ts.Node) {
 const ts = loadTypeScript();
 if (node && (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node))) return node.text;
 return undefined;
}
function jsxText(text: string) {
 return decodeMarkup(text.split(/\r\n|[\r\n]/u).map((line, i, lines) => {
  const value = line.replaceAll('\t', ' ');
  const left = i ? value.trimStart() : value;
  return i < lines.length - 1 ? left.trimEnd() : left;
 }).filter(Boolean).join(' '));
}

// Convert the HTML-like subset of HTM to a JSX fragment. Interpolations become
// opaque holes in the syntax tree. The parser receives no expression source.
const htmHole = '__helpra_htm_hole__';
function templateFragment(template: ts.TemplateLiteral, budget: SearchBudget) {
 const ts = loadTypeScript();
 const pieces = ts.isNoSubstitutionTemplateLiteral(template) ? [template.text] : [template.head.text, ...template.templateSpans.map(s => s.literal.text)];
 if (pieces.some(piece => piece.includes(htmHole) || /[{}]/u.test(piece))) return undefined;
 const markup = pieces.join('{' + htmHole + '}');
 const parsed = parseElementScript('fragment.tsx', 'const fragment = <>' + markup + '</>', budget);
 if (hasSyntaxErrors(parsed)) return undefined;
 const stmt = parsed.statements[0];
 if (stmt && ts.isVariableStatement(stmt)) {
  const value = stmt.declarationList.declarations[0]?.initializer;
  if (value && ts.isJsxFragment(value) && parsed.statements.length === 1) return value;
 }
 return undefined;
}
function parseElementScript(filename: string, source: string, budget: SearchBudget) {
 const ts = loadTypeScript();
 const file = parseScript(filename, source, budget);
 function account(node: ts.Node, depth: number) {
  budget.nodes(1, depth);
  ts.forEachChild(node, child => account(child, depth + 1));
 }
 account(file, 0);
 return file;
}
function hasSyntaxErrors(file: ts.SourceFile) {
 return 'parseDiagnostics' in file && Array.isArray(file.parseDiagnostics) && file.parseDiagnostics.length > 0;
}

/** Only follow the selected local export to its direct return expression.
 * Imported components, control flow, calls, spreads and computed values are opaque. */
export function parseReact(source: string, filename: string, exportName: string, budget: SearchBudget, observeOpening?: (node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) => void): ParsedSource {
 const ts = loadTypeScript();
 const file = parseElementScript(filename, source, budget);
 const declarations = new Map<string, ts.Node>(), exported = new Map<string, ts.Node>();
 const roots: SourceNode[] = [];
 if (hasSyntaxErrors(file)) return { roots, partial: true };
 for (const stmt of file.statements) {
  budget.nodes();
  const modifiers = ts.canHaveModifiers(stmt) && ts.getModifiers(stmt);
  const isExported = modifiers && modifiers.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
  if (ts.isFunctionDeclaration(stmt)) {
   if (stmt.name) declarations.set(stmt.name.text, stmt);
   if (isExported) exported.set(modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ? 'default' : stmt.name?.text ?? '', stmt);
  } else if (ts.isVariableStatement(stmt)) {
   for (const decl of stmt.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.initializer) {
    declarations.set(decl.name.text, decl.initializer);
    if (isExported) exported.set(decl.name.text, decl.initializer);
   }
  } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) exported.set('default', stmt.expression);
  else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
   for (const spec of stmt.exportClause.elements) exported.set(spec.name.text, spec.propertyName ?? spec.name);
  }
 }
 function extract(node: ts.Node, out: SourceNode[], depth: number) {
  budget.nodes(1, depth);
  if (ts.isParenthesizedExpression(node) || ts.isTypeAssertionExpression(node)) return extract(node.expression, out, depth + 1);
  if (ts.isJsxFragment(node)) {
   for (const child of node.children) extract(child, out, depth + 1);
  } else if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
   const open = ts.isJsxElement(node) ? node.openingElement : node;
   const tag = ts.isIdentifier(open.tagName) ? open.tagName.text : observeOpening ? open.tagName.getText() : undefined;
   if (!tag || excludedTag(tag) || !observeOpening && !/^[a-z][\w-]*$/u.test(tag)) return;
   observeOpening?.(open);
   const attrs = new Map<string, string>();
   for (const attr of open.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attr)) { attrs.clear(); continue; }
    const prop = attr.name.getText();
    if (/^on[A-Z]/u.test(prop) || ['key', 'ref', 'children', 'dangerouslySetInnerHTML'].includes(prop)) continue;
    const name = prop === 'className' ? 'class' : prop === 'htmlFor' ? 'for' : prop.toLowerCase();
    const init = attr.initializer;
    const value = !init ? '' : ts.isStringLiteral(init) ? decodeMarkup(init.text) : ts.isJsxExpression(init) ? literal(init.expression) : undefined;
    if (value === undefined || attr.getSourceFile() !== file && value.includes(htmHole)) attrs.delete(name); else attrs.set(name, value);
   }
   const children: SourceNode[] = [];
   if (ts.isJsxElement(node)) for (const child of node.children) extract(child, children, depth + 1);
   out.push({ tag: observeOpening ? tag : tag.toLowerCase(), attrs, children });
  } else if (ts.isJsxText(node)) out.push(jsxText(node.text));
  else if (ts.isJsxExpression(node) && node.expression) {
   const value = literal(node.expression);
   if (value !== undefined) out.push(value); else extract(node.expression, out, depth + 1);
  } else if (ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) && ['html', 'htm'].includes(node.tag.text)) {
   const fragment = templateFragment(node.template, budget);
   if (fragment) extract(fragment, out, depth + 1);
  }
 }
 let selected = exported.get(exportName);
 const seen = new Set<ts.Node>();
 while (selected && !seen.has(selected)) {
  budget.nodes();
  seen.add(selected);
  if (ts.isIdentifier(selected)) selected = declarations.get(selected.text);
  else if (ts.isParenthesizedExpression(selected) || ts.isTypeAssertionExpression(selected)) selected = selected.expression;
  else if (ts.isArrowFunction(selected) || ts.isFunctionExpression(selected) || ts.isFunctionDeclaration(selected)) selected = selected.body;
  else if (ts.isBlock(selected)) selected = selected.statements.find(ts.isReturnStatement)?.expression;
  else { extract(selected, roots, 0); break; }
 }
 // React and tagged templates describe possible source elements, never verified runtime DOM.
 return { roots, partial: true };
}
