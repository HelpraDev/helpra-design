import path from 'node:path';
import type ts from 'typescript';
import type { SharedPackageNode, SharedPackageTree } from '../contracts/project-component-dirs.js';
import { loadTypeScript } from './compilers.js';
import { hashBytes } from './paths.js';

export interface PackageFile { path: string; content: string }
export interface PackageSource {
  packageName: string;
  version: string;
  groups: string[];
  files: PackageFile[];
}

const groups = ['primitives', 'workspace', 'patterns', 'tokens'] as const;
const codeFile = /\.[cm]?tsx?$/;

function componentDeclaration(compiler: typeof ts, declaration: ts.Declaration): boolean {
  if (compiler.isFunctionDeclaration(declaration) || compiler.isClassDeclaration(declaration)) return true;
  if (!compiler.isVariableDeclaration(declaration)) return false;
  let value = declaration.initializer;
  while (value && (compiler.isAsExpression(value) || compiler.isSatisfiesExpression(value) || compiler.isParenthesizedExpression(value))) value = value.expression;
  if (!value) return false;
  if (compiler.isIdentifier(value) || compiler.isArrowFunction(value) || compiler.isFunctionExpression(value)) return true;
  if (!compiler.isCallExpression(value)) return false;
  const callee = compiler.isPropertyAccessExpression(value.expression) ? value.expression.name : value.expression;
  return compiler.isIdentifier(callee) && ['forwardRef', 'memo', 'lazy'].includes(callee.text);
}

export function buildSharedPackageTree(sourceId: string, source: PackageSource, contentHash: string): SharedPackageTree {
  const compiler = loadTypeScript();
  const files = new Map(source.files.map(file => ['/' + file.path, file.content]));
  const entries = groups.flatMap(group => {
    if (!source.groups.includes(group)) return [];
    const filename = ['/index.ts', '/index.tsx'].map(name => '/' + group + name).find(name => files.has(name));
    return filename ? [{ group, filename }] : [];
  });
  const root = source.groups.includes('root') && ['/index.ts', '/index.tsx'].find(filename => files.has(filename));
  if (root && !entries.some(entry => entry.group === 'primitives')) entries.push({ group: 'primitives', filename: root });
  const options: ts.CompilerOptions = { noLib: true, types: [], target: compiler.ScriptTarget.Latest, jsx: compiler.JsxEmit.Preserve,
    module: compiler.ModuleKind.ESNext, moduleResolution: compiler.ModuleResolutionKind.Bundler };
  const host: ts.CompilerHost = {
    getSourceFile: (name, target) => {
      const text = files.get(name);
      if (text === undefined) return undefined;
      const file = compiler.createSourceFile(name, text, target, true);
      const typeOnly = file.statements.filter(statement => compiler.isExportDeclaration(statement) && statement.isTypeOnly);
      if (!typeOnly.length) return file;
      let runtimeSource = text;
      for (const statement of [...typeOnly].reverse()) {
        runtimeSource = runtimeSource.slice(0, statement.getStart(file)) + runtimeSource.slice(statement.end);
      }
      return compiler.createSourceFile(name, runtimeSource, target, true);
    },
    fileExists: name => files.has(name),
    readFile: name => files.get(name),
    getCurrentDirectory: () => '/',
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getDefaultLibFileName: () => '',
    getNewLine: () => '\n',
    writeFile: () => undefined,
  };
  const program = compiler.createProgram(entries.map(entry => entry.filename), options, host);
  const checker = program.getTypeChecker();
  const components: SharedPackageNode[] = [];
  const tokens: SharedPackageNode[] = [];
  function node(group: SharedPackageNode['group'], name: string, filename: string, specifier: string): SharedPackageNode {
    return { id: 'shared-node-' + hashBytes(JSON.stringify([sourceId, group, name])).slice(7, 39),
      group, name, path: filename.slice(1), importSpecifier: specifier, hash: hashBytes(files.get(filename) ?? '') };
  }
  for (const { group, filename } of entries) {
    const entry = program.getSourceFile(filename);
    const module = entry && checker.getSymbolAtLocation(entry);
    if (!module) continue;
    const specifier = filename === root ? source.packageName : source.packageName + '/' + group;
    const exports = checker.getExportsOfModule(module).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const exported of exports) {
      if (exported.declarations?.some(compiler.isTypeOnlyImportOrExportDeclaration)) continue;
      const symbol = exported.flags & compiler.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const declaration = symbol.valueDeclaration;
      if (!declaration) continue;
      const file = declaration.getSourceFile().fileName;
      if (!files.has(file) || !codeFile.test(file)) continue;
      if (group === 'tokens') tokens.push(node(group, exported.name, file, specifier));
      else if (file.endsWith('.tsx') && /^[A-Z][A-Za-z0-9]*$/.test(exported.name) && componentDeclaration(compiler, declaration))
        components.push(node(group, exported.name, file, specifier));
    }
  }
  for (const file of source.files) {
    if (!(file.path.startsWith('tokens/') || file.path === 'tokens.css') || !file.path.endsWith('.css')) continue;
    tokens.push(node('tokens', path.posix.basename(file.path), '/' + file.path, source.packageName + '/tokens.css'));
  }
  return { packageName: source.packageName, version: source.version, contentHash, components, tokens };
}
