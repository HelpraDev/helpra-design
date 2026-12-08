import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';

export interface ExportRange { start: number; end: number }

/** Positions are in the verified source text. Type-only and ambient declarations have no runtime value. */
export function runtimeExports(source: ts.SourceFile): Map<string, ExportRange> {
  const ts = loadTypeScript();
  const locals = new Map<string, ExportRange>();
  const exported = new Map<string, ExportRange>();
  const aliases: { local: string; name: string }[] = [];
  for (const item of source.statements) {
    const modifiers = ts.canHaveModifiers(item) ? ts.getModifiers(item) : undefined;
    if (modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) continue;
    const isExport = modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
    const declare = (name: string | undefined, node: ts.Node) => {
      const range = { start: node.getStart(source), end: node.end };
      if (name) locals.set(name, range);
      if (isDefault) exported.set('default', range);
      else if (isExport && name) exported.set(name, range);
    };
    if ((ts.isFunctionDeclaration(item) && item.body) || ts.isClassDeclaration(item)) declare(item.name?.text, item);
    if (ts.isVariableStatement(item)) for (const declaration of item.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) declare(declaration.name.text, declaration);
    }
    if (ts.isExportAssignment(item)) {
      if (ts.isIdentifier(item.expression)) aliases.push({ local: item.expression.text, name: 'default' });
      else exported.set('default', { start: item.expression.getStart(source), end: item.expression.end });
    }
    if (ts.isExportDeclaration(item) && !item.isTypeOnly && !item.moduleSpecifier && item.exportClause && ts.isNamedExports(item.exportClause)) {
      for (const edge of item.exportClause.elements) if (!edge.isTypeOnly) aliases.push({ local: (edge.propertyName ?? edge.name).text, name: edge.name.text });
    }
  }
  for (const { local, name } of aliases) {
    const range = locals.get(local);
    if (range) exported.set(name, range);
  }
  return exported;
}
