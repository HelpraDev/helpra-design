import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import type ts from 'typescript';
import { loadTypeScript } from './compilers.js';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';

// The pinned TypeScript parser obtains all its node constructors from this
// allocator, including tokens and nodes later discarded by speculative parsing.
const constructors = ['getNodeConstructor', 'getTokenConstructor', 'getIdentifierConstructor',
 'getPrivateIdentifierConstructor', 'getSourceFileConstructor'] as const;
type NodeConstructor = new (kind: ts.SyntaxKind, pos: number, end: number) => ts.Node;
type Compiler = typeof ts & { objectAllocator: Record<typeof constructors[number], () => NodeConstructor> };

function createBudgetedParser() {
 // Load the trusted, installed compiler once per parser instance. Its allocator
 // and mutable parse state belong only to budgeted reads. No project code runs.
 const filename = fileURLToPath(import.meta.resolve('typescript'));
 const compilerModule = { exports: {} };
 compileFunction(readFileSync(filename, 'utf8'), ['module', 'require'], { filename })(compilerModule, undefined);
 const compiler = compilerModule.exports as Compiler;
 let activeBudget: ProjectReadBudget | undefined;
 for (const getter of constructors) {
  const Base = compiler.objectAllocator[getter]();
  class BudgetedNode extends Base {
   constructor(...args: ConstructorParameters<NodeConstructor>) {
    activeBudget?.nodes();
    super(...args);
   }
  }
  compiler.objectAllocator[getter] = () => BudgetedNode;
 }
 return (filename: string, source: string, budget: ProjectReadBudget, kind?: ts.ScriptKind) => {
  activeBudget = budget;
  try {
   // TypeScript infers TS, TSX, JSX or JS from the filename, including .[cm][jt]s.
   return compiler.createSourceFile(filename, source, compiler.ScriptTarget.Latest, true, kind);
  } finally { activeBudget = undefined; }
 };
}

let idleParser: ReturnType<typeof createBudgetedParser> | undefined;

export function parseScript(filename: string, source: string, budget?: ProjectReadBudget, kind?: ts.ScriptKind): ts.SourceFile {
 if (!budget) {
  const ts = loadTypeScript();
  return ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, kind);
 }
 return budget.parseSource(source, () => {
  const parse = idleParser ?? createBudgetedParser();
  // A thrown limit or an interrupted VM must discard any unfinished parser state.
  idleParser = undefined;
  const file = parse(filename, source, budget, kind);
  idleParser = parse;
  return file;
 }, 'typescript');
}
