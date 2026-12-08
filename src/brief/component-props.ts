import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';

export function declaredProps(path: string, content: string, exports: readonly string[]): string[] {
  const ts = loadTypeScript();
  const script = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  const types = new Map<string, readonly ts.TypeElement[]>();
  for (const statement of script.statements) {
    if (ts.isInterfaceDeclaration(statement)) types.set(statement.name.text, statement.members);
    if (ts.isTypeAliasDeclaration(statement) && ts.isTypeLiteralNode(statement.type)) types.set(statement.name.text, statement.type.members);
  }
  const props = new Set<string>();
  function read(parameter: ts.ParameterDeclaration | undefined) {
    if (!parameter) return;
    if (ts.isObjectBindingPattern(parameter.name)) for (const entry of parameter.name.elements) {
      const name = entry.propertyName ?? entry.name;
      if (!entry.dotDotDotToken && (ts.isIdentifier(name) || ts.isStringLiteral(name))) props.add(name.text);
    }
    const type = parameter.type;
    const fields = type && ts.isTypeLiteralNode(type) ? type.members
      : type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? types.get(type.typeName.text) : undefined;
    for (const field of fields ?? []) {
      const name = field.name;
      if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) props.add(name.text);
    }
  }
  for (const statement of script.statements) {
    if (ts.isFunctionDeclaration(statement)) {
      if (exports.includes(statement.name?.text ?? '') || ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) read(statement.parameters[0]);
    } else if (ts.isExportAssignment(statement) && (ts.isArrowFunction(statement.expression) || ts.isFunctionExpression(statement.expression))) {
      read(statement.expression.parameters[0]);
    } else if (ts.isVariableStatement(statement)) {
      for (const item of statement.declarationList.declarations) if (ts.isIdentifier(item.name) && exports.includes(item.name.text)
        && item.initializer && (ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer))) read(item.initializer.parameters[0]);
    }
  }
  return [...props].sort();
}

export function documentedProps(markdown: string) {
  const groups = /^[-*]?\s*\*\*(?:Props|Пропсы):\*\*\s*(.*)$/im.exec(markdown)?.[1]?.split(';') ?? [];
  const props = [], variants = [];
  for (const group of groups) {
    const matched = /^\s*`([A-Za-z_$][\w$-]*)`\s*(?:—|–|:|=|$)\s*(.*)$/.exec(group);
    if (!matched?.[1]) continue;
    props.push(matched[1]);
    if (matched[1] === 'variant') {
      for (const option of (matched[2] ?? '').split('|')) {
        const value = /^\s*`([\w-]+)`/.exec(option)?.[1];
        if (value) variants.push(value);
      }
    }
  }
  return { props, variants };
}
