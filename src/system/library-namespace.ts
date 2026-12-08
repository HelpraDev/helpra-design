import type ts from 'typescript';
import { loadTypeScript } from '../project/compilers.js';
import type { ModuleAnalysis, ModuleBinding, Namespace, SourceNode } from './source-analysis.js';

/** Bind this parsed module in isolation, so aliases and JSX references respect lexical scope. */
export function localChecker(source: ts.SourceFile): ts.TypeChecker {
  const ts = loadTypeScript();
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], allowJs: true, jsx: ts.JsxEmit.Preserve };
  const host: ts.CompilerHost = {
    getSourceFile: file => file === source.fileName ? source : undefined,
    fileExists: file => file === source.fileName, readFile: () => undefined,
    getDefaultLibFileName: () => '', getCurrentDirectory: () => '', getDirectories: () => [],
    getCanonicalFileName: file => file, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n', writeFile: () => {},
  };
  return ts.createProgram([source.fileName], options, host).getTypeChecker();
}

interface NamespaceBinding { binding: ts.Identifier; namespace: Namespace; member?: string }

/** Link imports after all re-export edges are known, then trace references in their lexical module. */
export function traceNamespaces(analysis: ModuleAnalysis, identifiers: Map<ModuleBinding, ts.Identifier>, resolve: (specifier: string, imported: string) => string | undefined): void {
  const groups = new Map<ts.SourceFile, NamespaceBinding[]>();
  for (const edge of analysis.imports) for (const binding of edge.bindings) {
    const identifier = identifiers.get(binding);
    const path = resolve(edge.specifier, binding.imported);
    if (!identifier || !path) {
      if (binding.imported === '*' && analysis.localExports.some(item => item.local === binding.local)) analysis.unknownLibraryUsage = true;
      continue;
    }
    const source = identifier.getSourceFile();
    const namespace = { path, members: new Set<string>() };
    binding.namespace = namespace;
    const group = groups.get(source) ?? [];
    group.push({ binding: identifier, namespace });
    groups.set(source, group);
  }
  for (const [source, roots] of groups) {
    if (analyzeLibraryNamespaces(source, roots, analysis.nodes)) analysis.unknownLibraryUsage = true;
  }
}

/** Attribute proven namespace selections to their JSX nodes. Any remaining value flow is unknown. */
function analyzeLibraryNamespaces(source: ts.SourceFile, roots: NamespaceBinding[], nodes: SourceNode[]): boolean {
  const ts = loadTypeScript();
  const checker = localChecker(source);
  const references = new Map<string, ts.Identifier[]>();
  const collect = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const group = references.get(node.text);
      if (group) group.push(node); else references.set(node.text, [node]);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const jsx = new Map(nodes.map(node => [node.offset, node]));
  const pending = [...roots];
  let incomplete = false;
  const follow = (value: ts.Expression, root: NamespaceBinding, member = root.member): void => {
    const { namespace } = root;
    const { members } = namespace;
    if (member !== undefined) members.add(member);
    const parent = value.parent;
    if ((ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent) || ts.isSatisfiesExpression(parent)) && parent.expression === value) {
      follow(parent, root, member);
    } else if (member === undefined && ts.isPropertyAccessExpression(parent) && parent.expression === value) {
      follow(parent, root, parent.name.text);
    } else if (member === undefined && ts.isElementAccessExpression(parent) && parent.expression === value && ts.isStringLiteralLike(parent.argumentExpression)) {
      follow(parent, root, parent.argumentExpression.text);
    } else if (ts.isVariableDeclaration(parent) && parent.initializer === value && (parent.parent.flags & ts.NodeFlags.Const)) {
      const statement = parent.parent.parent;
      if (ts.isVariableStatement(statement) && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) incomplete = true;
      if (ts.isIdentifier(parent.name)) pending.push({ binding: parent.name, namespace, member });
      else if (member === undefined && ts.isObjectBindingPattern(parent.name)) {
        for (const element of parent.name.elements) {
          const key = element.propertyName ?? element.name;
          if (!element.dotDotDotToken && !element.initializer && ts.isIdentifier(element.name) && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) {
            members.add(key.text);
            pending.push({ binding: element.name, namespace, member: key.text });
          } else incomplete = true;
        }
      } else incomplete = true;
    } else if (member !== undefined && (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent)) && parent.tagName === value) {
      const node = jsx.get(parent.getStart(source));
      if (node) node.namespaceMember = { path: namespace.path, name: member };
    } else if (member === undefined && ts.isIdentifier(value) && roots.includes(root) &&
      (ts.isExportSpecifier(parent) || (ts.isExportAssignment(parent) && parent.expression === value && !parent.isExportEquals))) {
      // These direct exports have explicit edges in the module graph.
      return;
    } else if (!(ts.isJsxClosingElement(parent) && parent.tagName === value)) {
      incomplete = true;
    }
  };

  const seen = new Set<ts.Symbol>();
  for (const root of pending) {
    const { binding } = root;
    const symbol = checker.getSymbolAtLocation(binding);
    if (!symbol) { incomplete = true; continue; }
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    for (const reference of references.get(binding.text) ?? []) {
      if (reference === binding) continue;
      const parent = reference.parent;
      const target = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent)
        : ts.isExportSpecifier(parent) ? checker.getExportSpecifierLocalTargetSymbol(parent) : checker.getSymbolAtLocation(reference);
      if (target === symbol) follow(reference, root);
    }
  }
  return incomplete;
}
