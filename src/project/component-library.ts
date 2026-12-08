import path from 'node:path';
import type ts from 'typescript';
import { loadTypeScript } from './compilers.js';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';
import { parseScript } from './parse-script.js';
import { manifestSchema } from '../contracts/project.schemas.js';

const root = manifestSchema.shape.components.value;
export const COMPONENT_LIBRARY = '@helpra/ui';
export const COMPONENT_BARREL = `${root}/index.ts`;
export const inComponentLibrary = (file: string): boolean => file.startsWith(`${root}/`);

/** Shared re-exports stay in the library. Their implementations can import project helpers. */
function checkComponentReexports(source: ts.SourceFile, budget?: ProjectReadBudget): void {
  const ts = loadTypeScript();
  if (!inComponentLibrary(source.fileName) || !/\.[cm]?[jt]sx?$/.test(source.fileName)) return;
  for (const statement of source.statements) {
    budget?.nodes();
    if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) continue;
    let decoded = specifier;
    try { for (let count = 0; count < 3; count++) decoded = decodeURIComponent(decoded); }
    catch { throw new DesignError('invalid_input', 'Malformed component re-export path', { path: source.fileName }); }
    const pathname = decoded.split(/[?#]/)[0] ?? '';
    const target = path.posix.normalize(pathname.startsWith('/') ? pathname.slice(1) : path.posix.join(path.posix.dirname(source.fileName), pathname));
    if (!inComponentLibrary(target)) throw new DesignError('path_outside_root', 'Component re-export escapes the shared library', { path: source.fileName });
  }
}

/** An inventory can retain a broken draft with a warning. Verification requires a clean parse. */
export function parseProjectScript(file: string, text: string, inventoryWarnings?: Diagnostic[], budget?: ProjectReadBudget): ts.SourceFile {
  const ts = loadTypeScript();
  const kind = /\.(?:html?|svg)$/i.test(file) ? ts.ScriptKind.JS : undefined;
  const source = parseScript(file, text, budget, kind) as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] };
  const [error] = source.parseDiagnostics;
  if (error) {
    const message = 'Invalid source syntax: ' + ts.flattenDiagnosticMessageText(error.messageText, ' ');
    if (!inventoryWarnings) throw new DesignError('invalid_input', message, { path: file });
    inventoryWarnings.push({ code: 'invalid_input', severity: 'warning', path: file, message });
  }
  checkComponentReexports(source, budget);
  return source;
}

export function isExplicitComponentBarrel(source: ts.SourceFile): boolean {
  const ts = loadTypeScript();
  return source.statements.every(statement => ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)
    && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
    && statement.moduleSpecifier.text.startsWith('./') && !/[%?#\\]/.test(statement.moduleSpecifier.text));
}

export function checkComponentBarrel(text: string, budget?: ProjectReadBudget): void {
  if (!isExplicitComponentBarrel(parseProjectScript(COMPONENT_BARREL, text, undefined, budget))) {
    throw new DesignError('unresolved_dependency', 'Shared library entry requires explicit named local re-exports', { path: COMPONENT_BARREL });
  }
}
