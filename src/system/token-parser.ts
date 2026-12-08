import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import type { Diagnostic } from '../contracts/common.js';
import { isRecord, TOKEN_TYPES, type TokenType } from './token-values.js';

export interface RawToken { path: string; type: TokenType; value: unknown; file: string; description?: string }
export interface ParsedTokens { tokens: Map<string, RawToken>; diagnostics: Diagnostic[] }

/** JSON.parse alone silently discards duplicate keys. Check its parsed JSON AST before flattening. */
export function duplicateJsonKeys(text: string): string[] {
  const ts = loadTypeScript();
  const source = ts.parseJsonText('tokens.json', text);
  const duplicates: string[] = [];
  const walk = (node: ts.Node, prefix: string): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set<string>();
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const name = ts.isStringLiteral(property.name) || ts.isIdentifier(property.name) ? property.name.text : property.name.getText(source);
        const path = prefix ? `${prefix}.${name}` : name;
        if (seen.has(name)) duplicates.push(path);
        seen.add(name);
        walk(property.initializer, path);
      }
    } else ts.forEachChild(node, child => walk(child, prefix));
  };
  walk(source, '');
  return duplicates;
}

export function parseTokenLayer(file: string, text: string | undefined, root: 'foundation' | 'semantic'): ParsedTokens {
  const tokens = new Map<string, RawToken>();
  const diagnostics: Diagnostic[] = [];
  const error = (code: string, message: string, pointer?: string): void => { diagnostics.push({ code, message, severity: 'error', path: file, ...(pointer ? { pointer } : {}) }); };
  if (text === undefined) { error('missing_reference', 'Token file is missing'); return { tokens, diagnostics }; }
  let document: unknown;
  try { document = JSON.parse(text); } catch { error('invalid_input', 'Token file is invalid JSON'); return { tokens, diagnostics }; }
  for (const duplicate of duplicateJsonKeys(text)) error('duplicate_token', 'Duplicate key in the same token layer', duplicate);
  if (!isRecord(document) || !isRecord(document[root]) || Object.keys(document).some(key => key !== root)) {
    error('invalid_token_layer', `Token document must have exactly one ${root} root`);
    return { tokens, diagnostics };
  }
  const visit = (value: unknown, path: string, inheritedType?: unknown): void => {
    if (!isRecord(value)) { error('invalid_input', 'Token/group must be an object', path); return; }
    const type = value.$type ?? inheritedType;
    const isToken = Object.hasOwn(value, '$value');
    for (const key of Object.keys(value)) {
      if (key.startsWith('$') && !['$type', '$description', ...(isToken ? ['$value'] : [])].includes(key)) error('unsupported_token_feature', `Unsupported token property ${key}`, path);
    }
    if (value.$description !== undefined && typeof value.$description !== 'string') error('invalid_input', '$description must be a string', path);
    if (isToken) {
      if (Object.keys(value).some(key => !key.startsWith('$'))) error('invalid_input', 'A token cannot also contain child tokens', path);
      if (typeof type !== 'string' || !TOKEN_TYPES.some(supported => supported === type)) { error('unsupported_token_type', `Unsupported or absent token type: ${String(type)}`, path); return; }
      tokens.set(path, { path, type: type as TokenType, value: value.$value, file, ...(typeof value.$description === 'string' ? { description: value.$description } : {}) });
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith('$')) continue;
      if (!/^[a-zA-Z0-9_-]+$/.test(key)) { error('unsupported_token_feature', 'Profile names allow letters, digits, underscore and hyphen only', `${path}.${key}`); continue; }
      visit(child, `${path}.${key}`, type);
    }
  };
  visit(document[root], root);
  return { tokens, diagnostics };
}
