import path from 'node:path';
import postcss from 'postcss';
import type ts from 'typescript';
import { loadTypeScript } from './compilers.js';
import type { z } from 'zod';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { dsLifecycleSchemas } from '../contracts/design-system-lifecycle.js';
import { componentSchema, type Component } from '../contracts/system.js';
import { validateComponents } from '../system/components.js';
import { analyzeFiles, type ModuleAnalysis } from '../system/source-analysis.js';
import { resolveModuleMember } from './module-resolution.js';
import { parseProjectScript } from './component-library.js';
import { linkedDesignSystemProjects } from './design-system-theme-edits.js';
import { editDesignSystem, type DesignSystemFiles } from './design-system-transaction.js';
import { jsonText } from './paths.js';
import type { ProjectWorkspace } from './workspace.js';

const descriptorPattern = /^components\/[^/]+\/component\.json$/;
const scriptPattern = /^components\/.+\.[cm]?[jt]sx?$/;
const allowedPackages = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']);

function isInternalModule(file: string, specifier: string, paths: Set<string>) {
  if (!/^\.\.?\/[\w./-]+$/.test(specifier)) return false;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  return target.startsWith('components/') && Boolean(resolveModuleMember(target, paths));
}

function checkScript(file: string, code: string, paths: Set<string>) {
  const ts = loadTypeScript();
  const source = parseProjectScript(file, code);
  function visit(node: ts.Node): void {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isImportEqualsDeclaration(node) || ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
      throw new DesignError('invalid_input', 'Component sources must use static ES module imports', { path: file });
    }
    if (specifier && (!ts.isStringLiteral(specifier) ||
      !allowedPackages.has(specifier.text) && !isInternalModule(file, specifier.text, paths))) {
      throw new DesignError('unresolved_dependency', 'Component imports must resolve to local components or React', { path: file });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  const result = ts.transpileModule(code, { fileName: file, reportDiagnostics: true, compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } });
  if (result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) {
    throw new DesignError('invalid_input', 'Component source did not compile', { path: file });
  }
}

export function assertDesignSystemCss(css: string, file: string, knownTokens?: Set<string>): void {
  try {
    const sheet = postcss.parse(css);
    sheet.walkAtRules(rule => {
      if (/^(?:import|namespace|document|font-face)$/i.test(rule.name) || /[\\]/.test(rule.name) || /\burl\s*\(/i.test(rule.params)) {
        throw new DesignError('invalid_input', 'External CSS resources and imports are unavailable', { path: file });
      }
    });
    sheet.walkDecls(declaration => {
      if (/[\\<>]/.test(declaration.value) || /\b(?:url|image-set|src|expression)\s*\(/i.test(declaration.value)) {
        throw new DesignError('invalid_input', 'CSS declaration uses a blocked construct', { path: file });
      }
      if (knownTokens) for (const ref of declaration.value.matchAll(/var\(\s*(--[\w-]+)\s*(?=[,)])/g)) {
        if (ref[1] && !knownTokens.has(ref[1]) && ![...sheet.nodes].some(node => node.type === 'rule' &&
          node.nodes.some(child => child.type === 'decl' && child.prop === ref[1]))) {
          throw new DesignError('missing_reference', `Unknown CSS token ${ref[1]}`, { path: file });
        }
      }
    });
  } catch (error) {
    if (error instanceof DesignError) throw error;
    throw new DesignError('invalid_input', 'Invalid CSS file', { path: file });
  }
}

export async function readDesignSystemComponents(files: DesignSystemFiles) {
  const entries = new Map<string, Component>();
  const ids = new Set<string>();
  for (const file of files.paths().filter(file => descriptorPattern.test(file))) {
    const raw: unknown = JSON.parse(await files.text(file) ?? '');
    const component = componentSchema.parse(raw);
    if (ids.has(component.id)) throw new DesignError('source_conflict', 'Duplicate design-system component ID', { componentId: component.id });
    ids.add(component.id);
    entries.set(file, component);
  }
  return entries;
}

export async function checkDesignSystemComponents(files: DesignSystemFiles, knownTokens?: Set<string>): Promise<Diagnostic[]> {
  const records = await readDesignSystemComponents(files);
  const sources: Record<string, string> = {};
  const paths = new Set(files.paths().filter(file => file.startsWith('components/')));
  for (const file of paths) {
    if (scriptPattern.test(file)) {
      const content = await files.text(file) ?? '';
      checkScript(file, content, paths);
      sources[file] = content;
    } else if (/\.(?:md|html?|css)$/.test(file)) {
      const content = await files.text(file) ?? '';
      if (file.endsWith('.css') && files.changes.has(file)) assertDesignSystemCss(content, file, knownTokens);
      sources[file] = content;
    }
  }
  return validateComponents([...records.values()], sources).diagnostics;
}

export async function knownDesignSystemCssTokens(files: DesignSystemFiles, generated: string[]): Promise<Set<string>> {
  const names = new Set(generated);
  const css = await files.text('tokens.css');
  if (css) postcss.parse(css).walkDecls(/^--/, decl => { names.add(decl.prop); });
  return names;
}

export async function upsertDesignSystemComponent(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_upsert_design_system_component>) {
  const { value: component, ...mutation } = await editDesignSystem(workspace, input, async files => {
    const draft = input.component;
    const folder = `components/${draft.slug}`;
    const file = `${folder}/component.json`;
    const records = await readDesignSystemComponents(files);
    if ([...records].some(([member, record]) => record.id === draft.id && member !== file) ||
      (records.has(file) && records.get(file)?.id !== draft.id)) throw new DesignError('source_conflict', 'Component ID and slug must identify the same component');
    const source = `${folder}/${draft.kind === 'react' ? 'index.tsx' : 'index.js'}`;
    const readme = `${folder}/README.md`;
    const previous = records.get(file);
    const entry = componentSchema.parse({
      schemaVersion: 1, id: draft.id, name: draft.name,
      source: { kind: draft.kind, path: source, exportName: draft.exportName },
      variants: draft.variants, baseComponentIds: draft.baseComponentIds, examples: draft.examples,
      mappingStatus: 'mapped', readme, extensions: draft.css === undefined ? previous?.extensions : { ...previous?.extensions, css: `${folder}/styles.css` },
    });
    if (previous && previous.source.path !== source) files.set(previous.source.path, null);
    files.set(file, jsonText(entry));
    files.set(source, draft.code);
    files.set(readme, draft.readme ?? await files.text(readme) ?? `# ${draft.name}\n`);
    if (draft.css !== undefined) files.set(`${folder}/styles.css`, draft.css);
    const tokenCss = await knownDesignSystemCssTokens(files, []);
    const errors = await checkDesignSystemComponents(files, tokenCss);
    if (errors.length) throw new DesignError('invalid_input', errors[0]?.message ?? 'Component validation failed', { diagnostics: errors });
    return entry;
  });
  return { ...mutation, component };
}

function referencesComponent(analysis: ModuleAnalysis, slug: string, id: string, exportName: string | undefined, library: string) {
  return analysis.imports.some(item => item.specifier.includes(`components/${slug}/`) ||
    item.specifier === library && (!exportName || item.bindings.some(binding => binding.imported === exportName || binding.imported === '*'))) ||
    analysis.nodes.some(node => node.componentLabel === id);
}

export async function deleteDesignSystemComponent(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_delete_design_system_component>) {
  const { value: _value, ...mutation } = await editDesignSystem(workspace, input, async files => {
    const records = await readDesignSystemComponents(files);
    const match = [...records].find(([, component]) => component.id === input.componentId);
    if (!match) throw new DesignError('missing_reference', 'Unknown component');
    const [file, component] = match;
    const folder = path.posix.dirname(file), slug = path.posix.basename(folder);
    const dependents = [...records.values()].filter(record => record.baseComponentIds.includes(component.id));
    if (dependents.length) throw new DesignError('source_conflict', 'Other system components depend on this component', { usages: dependents.map(item => ({ componentId: item.id })) });
    if (!input.allowIfUsed) {
      const projects = await linkedDesignSystemProjects(workspace, input.systemId);
      const usages = [];
      for (const { entry } of projects) {
        const snapshot = await workspace.openSnapshot(entry.workingCopyId, undefined);
        for (const member of snapshot.record.files) {
          if (!/\.(?:html?|[cm]?[jt]sx?)$/i.test(member.path) || member.path.startsWith('design-system/')) continue;
          const { content } = await snapshot.readFile(member.path);
          const analyses = analyzeFiles({ [member.path]: content });
          const analysis = analyses.get(member.path);
          if (analysis && referencesComponent(analysis, slug, component.id, component.source.exportName,
            files.system.importSpecifier ?? '@helpra/ui')) usages.push({ workingCopyId: entry.workingCopyId, path: member.path });
        }
      }
      if (usages.length) throw new DesignError('source_conflict', 'Design system component is still used', { usages });
    }
    for (const member of files.paths().filter(member => member.startsWith(`${folder}/`))) files.set(member, null);
  });
  return mutation;
}
