import type { Diagnostic } from '../contracts/common.js';
import type { System } from '../contracts/system.js';
import { systemThemeIds } from './theme-layers.js';
import { parseTokenLayer, type RawToken } from './token-parser.js';
import { isRecord, tokenCssName, tokenCssValue, validTokenValue, type TokenType, type TokenValue } from './token-values.js';

export type SourceFiles = Readonly<Record<string, string>>;
export type Theme = string;
export interface CatalogToken { path: string; type: TokenType; value: TokenValue; cssName: string; cssValue: string; source: string; alias?: string; description?: string }
export interface TokenCompilation { theme: Theme; css: string; catalog: CatalogToken[]; diagnostics: Diagnostic[]; passed: boolean }
export interface TokenBuild { byTheme: Record<string, TokenCompilation>; light?: TokenCompilation; dark?: TokenCompilation; passed: boolean }

export function dependentTokenPaths(path: string, catalog: CatalogToken[]): Set<string> {
  const paths = new Set([path]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const token of catalog) if (token.alias && paths.has(token.alias) && !paths.has(token.path)) { paths.add(token.path); grew = true; }
  }
  return paths;
}

function containsUnsupportedReference(value: unknown): boolean {
  if (typeof value === 'string') return /[{}]/.test(value);
  if (Array.isArray(value)) return value.some(containsUnsupportedReference);
  return isRecord(value) && ('$ref' in value || Object.values(value).some(containsUnsupportedReference));
}

function resolveTheme(theme: Theme, tokens: Map<string, RawToken>, diagnostics: Diagnostic[]): TokenCompilation {
  const resolved = new Map<string, CatalogToken>();
  const failed = new Set<string>();
  const visiting = new Set<string>();
  const error = (token: RawToken, code: string, message: string): undefined => {
    diagnostics.push({ code, message: `${theme}: ${message}`, severity: 'error', path: token.file, pointer: token.path });
    failed.add(token.path);
    return undefined;
  };
  const resolve = (path: string): CatalogToken | undefined => {
    if (resolved.has(path)) return resolved.get(path);
    if (failed.has(path)) return undefined;
    const token = tokens.get(path);
    if (!token) return undefined;
    if (visiting.has(path)) return error(token, 'token_cycle', `Cyclic alias involving ${path}`);
    visiting.add(path);
    let value = token.value;
    let alias: string | undefined;
    if (typeof value === 'string' && /^\{[^{}]+\}$/.test(value)) {
      alias = value.slice(1, -1);
      const target = tokens.get(alias);
      if (!target) { visiting.delete(path); return error(token, 'missing_reference', `Alias target ${alias} is missing`); }
      if (target.type !== token.type) { visiting.delete(path); return error(token, 'token_type_mismatch', `Alias ${path} (${token.type}) points to ${alias} (${target.type})`); }
      const targetValue = resolve(alias);
      if (!targetValue) { visiting.delete(path); failed.add(path); return undefined; }
      value = targetValue.value;
    } else if (containsUnsupportedReference(value)) {
      visiting.delete(path); return error(token, 'unsupported_token_feature', 'Only complete-token {path.to.token} aliases are supported');
    }
    visiting.delete(path);
    if (token.type === 'color' && isRecord(value) && value.colorSpace !== 'srgb') return error(token, 'unsupported_token_feature', 'Only sRGB color objects are supported');
    if (!validTokenValue(token.type, value)) return error(token, 'token_type_mismatch', `Invalid ${token.type} literal for ${path}`);
    const result: CatalogToken = { path, type: token.type, value, cssName: tokenCssName(path), cssValue: tokenCssValue(token.type, value), source: token.file, ...(alias ? { alias } : {}), ...(token.description ? { description: token.description } : {}) };
    resolved.set(path, result);
    return result;
  };
  for (const path of [...tokens.keys()].sort()) resolve(path);
  const catalog = [...resolved.values()].sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const cssNames = new Map<string, string>();
  for (const token of catalog) {
    const existing = cssNames.get(token.cssName);
    if (existing) diagnostics.push({ code: 'token_css_collision', message: `${theme}: ${existing} and ${token.path} map to ${token.cssName}`, severity: 'error', path: token.source, pointer: token.path });
    cssNames.set(token.cssName, token.path);
  }
  const passed = !diagnostics.some(item => item.severity === 'error');
  const css = passed ? `/* Generated from JSON. Do not edit. Theme: ${theme}. */\n:root {\n${catalog.map(token => `  ${token.cssName}: ${token.cssValue};`).join('\n')}\n}\n` : '';
  return { theme, css, catalog, diagnostics, passed };
}

/** Foundation is immutable across themes; only the distinct semantic layer may supply theme values. */
export function compileDesignTokens(system: System, files: SourceFiles): TokenBuild {
  const foundation = parseTokenLayer(system.tokens.foundation, files[system.tokens.foundation], 'foundation');
  const layers = systemThemeIds(system).flatMap(theme => {
    const file = system.tokens[theme];
    return file ? [{ theme, file, ...parseTokenLayer(file, files[file], 'semantic') }] : [];
  });
  const typesByRole = new Map<string, Set<TokenType>>();
  for (const role of system.requiredRoles) typesByRole.set(role.startsWith('semantic.') ? role : `semantic.${role}`, new Set());
  for (const layer of layers) for (const { path, type } of layer.tokens.values()) {
    const types = typesByRole.get(path) ?? new Set();
    types.add(type);
    typesByRole.set(path, types);
  }
  const paths = Object.values(system.tokens);
  const duplicatePaths = new Set(paths.filter((file, index) => paths.indexOf(file) !== index));
  const compiled = layers.map(({ theme, file, tokens, diagnostics }) => {
    const issues = [...foundation.diagnostics, ...diagnostics];
    for (const [path, types] of typesByRole) {
      if (!tokens.has(path)) issues.push({ code: 'missing_semantic_role', message: `${theme}: Missing semantic role ${path}`, severity: 'error', path: file, pointer: path });
      else if (types.size > 1) issues.push({ code: 'token_type_mismatch', message: `${theme}: Role ${path} has different types between themes`, severity: 'error', path: file, pointer: path });
    }
    if (!foundation.tokens.size || !tokens.size) issues.push({ code: 'missing_semantic_role', message: `${theme}: Foundation and semantic token layers must both be nonempty`, severity: 'error', path: file });
    if (duplicatePaths.has(file)) issues.push({ code: 'unauthorized_token_override', message: 'Foundation and theme layers must use distinct source files', severity: 'error', path: file });
    return resolveTheme(theme, new Map([...foundation.tokens, ...tokens]), issues);
  });
  const byTheme = Object.fromEntries(compiled.map(theme => [theme.theme, theme]));
  return {
    byTheme,
    ...(byTheme.light ? { light: byTheme.light } : {}),
    ...(byTheme.dark ? { dark: byTheme.dark } : {}),
    passed: compiled.length >= 2 && compiled.every(theme => theme.passed),
  };
}
