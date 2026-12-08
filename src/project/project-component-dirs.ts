import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { loadTypeScript } from './compilers.js';
import type { z } from 'zod';
import { DesignError, relativePathSchema } from '../contracts/common.js';
import { componentDirectoryPathSchema, localComponentDirs, projectComponentDirsSchema, type ComponentDirectoryEntry, type listProjectComponentDirsInputSchema, type manageProjectComponentDirsInputSchema } from '../contracts/project-component-dirs.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { manifestSchema, type ApplyChangesInput, type Manifest, type WorkspaceService } from '../contracts/project.js';
import { descriptorText } from './format.js';
import { componentDirectoryId, componentImportPrefix } from './component-aliases.js';
import { isForbiddenSourcePath, isMissing, resolveProjectPath } from './paths.js';
import { readDescriptor } from './snapshot-topology.js';
import { directoryId, sharedPackageDirectories } from './shared-package-directories.js';

const writable = /(?:\.(?:[jt]sx?|css|md|json)|\.fragment\.html)$/i;
const virtualPrefix = '@component-dir/';


export async function validateComponentDirs(root: string, paths: ComponentDirectoryEntry[]): Promise<void> {
  for (const relative of localComponentDirs(projectComponentDirsSchema.parse(paths))) {
    const filename = await resolveProjectPath(root, relative);
    try {
      if (!(await lstat(filename)).isDirectory()) throw new DesignError('invalid_input', 'Component path is not a directory', { path: relative });
    } catch (error) { if (!isMissing(error)) throw error; }
  }
}

export function componentChangePath(manifest: Manifest, input: string): string {
  if (!input.startsWith(virtualPrefix)) return input;
  const separator = input.indexOf('/', virtualPrefix.length);
  const id = input.slice(virtualPrefix.length, separator);
  const directory = localComponentDirs(manifest.componentDirs).find(dir => componentDirectoryId(dir) === id);
  const name = input.slice(separator + 1);
  if (separator < 0 || !directory || !relativePathSchema.safeParse(name).success || !writable.test(name) || name.includes('%')) {
    throw new DesignError('forbidden_path', 'Invalid project component file');
  }
  const relative = `${directory}/${name}`;
  if (isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'Private project component file');
  return relative;
}

function exportsOf(path: string, text: string): string[] {
  const ts = loadTypeScript();
  const script = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
  const names = new Set<string>();
  for (const statement of script.statements) {
    if (ts.isExportAssignment(statement)) names.add('default');
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const item of statement.exportClause.elements) if (!item.isTypeOnly) names.add(item.name.text);
    }
    if (!ts.canHaveModifiers(statement)) continue;
    const modifiers = ts.getModifiers(statement);
    if (!modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (modifiers.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) names.add('default');
    else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) names.add(statement.name.text);
    else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
    }
  }
  return [...names].sort();
}

export async function projectComponentDirs(reader: SnapshotReader | undefined, manifest: Manifest, maximumComponents = 100,
  workspace?: WorkspaceService, query?: z.output<typeof listProjectComponentDirsInputSchema>) {
  const componentDirs = manifest.componentDirs ?? [];
  const localDirs = localComponentDirs(componentDirs);
  const writeTarget = manifest.defaultComponentDir ?? localDirs[0];
  let remaining = maximumComponents;
  const shared = query ? await sharedPackageDirectories(workspace?.sharedPackages, componentDirs, query.workingCopyId, query.contentRevision, query, manifest.designSystemRef?.systemId) : [];
  const projectComponentDirs = await Promise.all((query?.sourceId ? [] : localDirs).map(async relativePath => {
    const dirId = componentDirectoryId(relativePath);
    const importPrefix = componentImportPrefix(relativePath);
    const virtualWritePrefix = `${virtualPrefix}${dirId}/`;
    const files = reader?.record.files.filter(file => file.path.startsWith(relativePath + '/') && /(?:\.[jt]sx?|\.fragment\.html)$/i.test(file.path)) ?? [];
    const selected = files.filter(file => file.size <= 256 * 1024).slice(0, Math.max(0, remaining));
    remaining -= selected.length;
    const components = [];
    for (const file of selected) {
      const filename = file.path.slice(relativePath.length + 1);
      const fragment = filename.endsWith('.fragment.html');
      const exports = fragment || !reader ? [] : exportsOf(file.path, (await reader.readFile(file.path)).content);
      if (!fragment && !exports.length) continue;
      components.push({ name: fragment ? path.posix.basename(filename, '.fragment.html') : path.posix.basename(filename, path.posix.extname(filename)), exports,
        virtualPath: virtualWritePrefix + filename, importSpecifier: fragment ? '/' + file.path : importPrefix + '/' + filename });
    }
    return {
      dirId, kind: 'project_relative' as const, label: relativePath, relativePath, importPrefix, virtualWritePrefix,
      isDefaultWriteTarget: relativePath === writeTarget, componentCount: components.length, components,
      ...(selected.length < files.length ? { partial: true } : {}),
    };
  }));
  const indexed = new Map([...projectComponentDirs, ...shared.map(item => item.directory)].map(dir => [dir.dirId, dir]));
  const sharedComponent = shared.find(item => item.sharedComponent)?.sharedComponent;
  return { componentDirs, projectComponentDirs: componentDirs.flatMap(entry => {
    const dir = indexed.get(directoryId(entry));
    return dir ? [dir] : [];
  }), defaultWriteTarget: writeTarget ? virtualPrefix + componentDirectoryId(writeTarget) + '/' : 'components/',
    ...(sharedComponent ? { sharedComponent } : {}),
    ...(query ? { availableSharedPackages: workspace?.sharedPackages?.list(manifest.designSystemRef?.systemId) ?? [] } : {}),
  };
}
export type ProjectComponentDirs = Awaited<ReturnType<typeof projectComponentDirs>>;

export async function manageProjectComponentDirs(workspace: WorkspaceService, input: z.output<typeof manageProjectComponentDirsInputSchema>) {
  const { workingCopyId, expectedRevision, operationId, action, relativePath, dirId, sourceId } = input;
  if ([relativePath, dirId, sourceId].filter(value => value !== undefined).length > 1)
    throw new DesignError('invalid_input', 'Provide a single component directory selector');
  const [reader, entry] = await Promise.all([
    workspace.openSnapshot(workingCopyId, expectedRevision),
    workspace.listWorkingCopies().then(entries => entries.find(copy => copy.workingCopyId === workingCopyId)),
  ]);
  if (!entry) throw new DesignError('project_not_registered', 'Unknown project');
  const filename = 'design.manifest.json';
  const manifest = await readDescriptor(reader, filename, manifestSchema);
  const current = manifest.componentDirs ?? [];
  const directory = relativePath ?? (sourceId ? { kind: 'shared_package' as const, sourceId } : current.find(entry => directoryId(entry) === dirId));
  let dirs = current;
  let defaultDir = manifest.defaultComponentDir ?? localComponentDirs(current)[0];
  let captured;
  if (action === 'reorder') {
    const existing = new Map(current.map(entry => [directoryId(entry), entry]));
    const ordered = input.paths?.map(directoryId) ?? input.dirIds;
    if (!ordered || ordered.length !== current.length || new Set(ordered).size !== current.length
      || ordered.some(id => !existing.has(id))) throw new DesignError('invalid_input', 'Reorder must include each connected directory');
    dirs = projectComponentDirsSchema.parse(ordered.map(id => existing.get(id)));
  } else {
    if (!directory) throw new DesignError('invalid_input', 'Provide a component directory');
    const normalized = typeof directory === 'string' ? componentDirectoryPathSchema.parse(directory) : directory;
    const id = directoryId(normalized);
    const existing = current.some(entry => directoryId(entry) === id);
    if (action === 'add') {
      if (typeof normalized !== 'string' && !existing) {
        captured = await workspace.sharedPackages?.capture(normalized.sourceId, manifest.designSystemRef?.systemId);
        if (!captured) throw new DesignError('missing_reference', 'Shared package source is unavailable');
      }
      dirs = existing ? current : projectComponentDirsSchema.parse([...current, normalized]);
    } else {
      if (!existing) throw new DesignError('missing_reference', 'Unknown component directory');
      if (action === 'remove') dirs = current.filter(entry => directoryId(entry) !== id);
      else if (typeof normalized === 'string') defaultDir = normalized;
      else throw new DesignError('forbidden_path', 'Shared packages are read-only');
    }
  }
  await validateComponentDirs(entry.rootPath, dirs);
  const next = { ...manifest, componentDirs: dirs, defaultComponentDir: defaultDir && dirs.includes(defaultDir) ? defaultDir : localComponentDirs(dirs)[0] };
  const changes: ApplyChangesInput['changes'] = [{ path: filename, expectedHash: reader.members.get(filename)?.hash ?? null, content: descriptorText(next) }];
  const result = await workspace.applyFiles({ workingCopyId, operationId, expectedRevision, changeScope: { kind: 'project' }, changes });
  if (typeof directory === 'object' && captured) await workspace.sharedPackages?.remember(workingCopyId, result.contentRevision, directory.sourceId, captured, manifest.designSystemRef?.systemId);
  await workspace.sharedPackages?.rememberRevision(workingCopyId, result.contentRevision, dirs, manifest.designSystemRef?.systemId);
  return { ...result, ...(await projectComponentDirs(await workspace.openSnapshot(workingCopyId, result.contentRevision), next, 100, workspace, { workingCopyId })) };
}
