import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import { COMPONENT_LIBRARY } from '../project/component-library.js';
import type { EntryPoint } from '../contracts/project.js';
import type { ShellProfile } from '../contracts/project-brief.js';
import type { SearchBudget } from '../search/budget.js';
import { parseHtml } from '../search/html.js';
import { parseReact } from '../search/jsx.js';
import type { SourceNode } from '../search/source.js';
import { localChecker } from '../system/library-namespace.js';

export interface ShellEvidence { profile: ShellProfile; nativeUses: Map<string, number> }

// Only count lexical imports that appear as JSX in the selected export's return tree.
function nativeExport(checker: ts.TypeChecker, tag: ts.JsxTagNameExpression, importSpecifier: string) {
 const ts = loadTypeScript();
 const name = ts.isPropertyAccessExpression(tag) ? tag.expression : tag;
 if (!ts.isIdentifier(name)) return;
 const decl = checker.getSymbolAtLocation(name)?.declarations?.[0];
 if (!decl) return;
 if (ts.isImportSpecifier(decl) && ts.isIdentifier(tag)) {
  const clause = decl.parent.parent, from = clause.parent.moduleSpecifier;
  if (!decl.isTypeOnly && !clause.isTypeOnly && ts.isStringLiteral(from) && from.text === importSpecifier) return (decl.propertyName ?? decl.name).text;
 }
 if (ts.isNamespaceImport(decl) && ts.isPropertyAccessExpression(tag)) {
  const from = decl.parent.parent.moduleSpecifier;
  if (!decl.parent.isTypeOnly && ts.isStringLiteral(from) && from.text === importSpecifier) return tag.name.text;
 }
}

export function profileShell(entry: EntryPoint, source: string, budget: SearchBudget, importSpecifier = COMPONENT_LIBRARY): ShellEvidence {
 const ts = loadTypeScript();
 const profile: ShellProfile = { partial: false, hasSidebar: false, hasHeader: false, hasRightPanel: false, hasModal: false,
  headings: [], landmarkTags: [], topClasses: [], cssVariablesUsed: [], componentsUsed: [] };
 const nativeUses = new Map<string, number>();
 function add(list: string[], value: string) {
  if (list.length < 12 && value && value.length <= 200 && !list.includes(value)) list.push(value);
 }
 function variables(text: string) {
  if (profile.cssVariablesUsed.length < 12) for (const match of text.matchAll(/var\(\s*(--[\w-]+)/gu)) {
   add(profile.cssVariablesUsed, match[1] ?? '');
   if (profile.cssVariablesUsed.length === 12) break;
  }
 }
 let checker: ts.TypeChecker | undefined;
 function opening(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) {
  const tag = node.tagName.getText();
  if (/^[A-Z]/u.test(tag) || tag.includes('.')) {
   checker ??= localChecker(node.getSourceFile());
   const exported = nativeExport(checker, node.tagName, importSpecifier);
   add(profile.componentsUsed, exported ?? tag);
   if (exported) nativeUses.set(exported, (nativeUses.get(exported) ?? 0) + 1);
  }
  for (const attr of node.attributes.properties) if (ts.isJsxAttribute(attr) && attr.name.getText() === 'style' && attr.initializer) variables(attr.initializer.getText());
 }
 const parsed = entry.kind === 'html' ? parseHtml(source, budget, variables)
  : parseReact(source, entry.path, entry.exportName ?? 'default', budget, opening);
 profile.partial = parsed.partial;
 function visit(node: SourceNode, depth: number, heading?: { text: string }) {
  budget.nodes(1, depth);
  if (typeof node === 'string') {
   if (heading) heading.text += node.slice(0, 200 - heading.text.length);
   return;
  }
  const tag = node.tag, role = node.attrs.get('role'), classes = node.attrs.get('class') ?? '';
  const id = node.attrs.get('id') ?? '';
  const classNames = classes.split(/\s+/u);
  const tokens = [tag, id, ...classNames].map(name => name.replace(/([a-z])([A-Z])/gu, '$1-$2').toLowerCase()
   .replaceAll('_', '-').replace(/^helpra-/u, ''));
  const structure = (pattern: RegExp) => tokens.some(token => pattern.test(token));
  const rightPanel = structure(/^(?:right-?(?:panel|sidebar|rail)|(?:panel|sidebar)-?right|chat-?panel)$/u);
  profile.hasRightPanel ||= rightPanel;
  profile.hasSidebar ||= !rightPanel && (tag === 'aside' || role === 'complementary' || structure(/^(?:(?:app|shell)-)?(?:side-?bar|side-?nav|nav-?rail)$/u));
  profile.hasHeader ||= tag === 'header' || role === 'banner' || structure(/^(?:top-?bar|app-?header)$/u);
  profile.hasModal ||= tag === 'dialog' || role === 'dialog' || role === 'alertdialog' || node.attrs.get('aria-modal') === 'true' || structure(/^modal$/u);
  if (['header', 'main', 'nav', 'aside', 'section', 'footer', 'dialog'].includes(tag)) add(profile.landmarkTags, tag);
  for (const name of classNames) if (/^[\w-]+$/u.test(name)) add(profile.topClasses, name);
  const marker = node.attrs.get('data-component-id');
  if (marker) add(profile.componentsUsed, marker);
  variables(node.attrs.get('style') ?? '');
  const title = /^h[1-6]$/u.test(tag) || role === 'heading' ? { text: '' } : undefined;
  for (const child of node.children) visit(child, depth + 1, title ?? heading);
  if (title) add(profile.headings, title.text.replace(/\s+/gu, ' ').trim().slice(0, 200));
 }
 for (const root of parsed.roots) visit(root, 0);
 return { profile, nativeUses };
}
