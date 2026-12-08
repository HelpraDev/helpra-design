import { localComponentDirs } from '../contracts/project-component-dirs.js';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';
import type { FileCache } from './file-cache.js';
import type { z } from 'zod';
import { artboardSchema, canvasSchema, designLockSchema, manifestSchema, pageSchema, type Manifest, type ProjectTopology, type WorkspaceService } from '../contracts/project.js';
import { componentSchema, systemSchema, type Component, type System } from '../contracts/system.js';
import { inputErrorDetails } from '../contracts/input-errors.js';
import { DescriptorReadBudget } from './descriptor-read-budget.js';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { assertProjectFile, isMissing, jsonText, projectEntries, readProjectBytes, readProjectFile, resolveProjectPath } from './paths.js';
import { recordLiveTraceFile, type LiveScanTrace } from './live-cache-verify.js';

export async function parseFile<T>(root: string, relative: string, schema: z.ZodType<T>, budget?: ProjectReadBudget, designSystemRoot?: string, cache?: FileCache, trace?: LiveScanTrace, descriptors?: DescriptorReadBudget, signal?: AbortSignal, knownLive?: ReadonlySet<string>): Promise<T> {
  try {
    if ((cache || trace || descriptors || signal || knownLive) && !budget) {
      const traceNowNs = trace ? BigInt(Date.now()) * 1_000_000n : 0n;
      return await readProjectFile(root, relative, {
        designSystemRoot, admitBytes: descriptors?.admit, signal, knownLiveMember: knownLive?.has(relative),
        ...(cache ? { memo: { cache, key: schema } } : {}),
        onStat: trace
          ? (filename, stat) => recordLiveTraceFile(trace, 'derived', traceNowNs, filename, stat)
          : undefined,
      }, bytes => parseDescriptor(JSON.parse(bytes.toString('utf8')) as unknown, relative, schema));
    }
    const source = (await readProjectBytes(root, relative, false, undefined, budget, designSystemRoot, undefined, signal, knownLive?.has(relative))).toString('utf8');
    const validate = (value: unknown) => parseDescriptor(value, relative, schema);
    return budget ? budget.parseJson(source, validate) : validate(JSON.parse(source));
  } catch (error) {
    if (isMissing(error)) throw new DesignError('missing_reference', `Required project file is missing: ${relative}`, { path: relative });
    if (error instanceof SyntaxError) throw new DesignError('invalid_input', `Invalid JSON: ${relative}`, { path: relative });
    throw error;
  }
}
export function parseDescriptor<T>(value: unknown, relative: string, schema: z.ZodType<T>): T {
  if (typeof value === 'object' && value !== null && 'schemaVersion' in value && value.schemaVersion !== 1) throw new DesignError('unsupported_schema_version', `Unsupported schema version in ${relative}. Preview an explicit migration with a before snapshot; the file was not changed.`, { path: relative, supportedVersion: 1, migration: 'Export a backup, map fields to schemaVersion 1, then apply the migration explicitly.' });
  const result = schema.safeParse(value);
  if (!result.success) throw new DesignError('invalid_input', `Invalid descriptor: ${relative}`, { path: relative, ...inputErrorDetails(schema, result.error.issues, relative === 'topology value' ? ['value'] : [relative]) });
  return result.data;
}
export type DesignSystemRootInput = string | ((manifest: Manifest) => Promise<string | undefined>);
export interface LoadedProject { manifest: Manifest; topology: ProjectTopology; system?: System; components: { path: string; value: Component }[]; diagnostics: Diagnostic[] }
export async function loadProject(root: string, budget?: ProjectReadBudget, designSystemRootInput?: DesignSystemRootInput, cache?: FileCache, trace?: LiveScanTrace, signal?: AbortSignal, knownLive?: ReadonlySet<string>): Promise<LoadedProject> {
  const descriptors = new DescriptorReadBudget();
  const read = <T>(file: string, schema: z.ZodType<T>, systemRoot?: string) =>
    parseFile(root, file, schema, budget, systemRoot, cache, trace, descriptors, signal, knownLive);
  const manifest = await read('design.manifest.json', manifestSchema);
  if (manifest.defaultComponentDir && !manifest.componentDirs?.includes(manifest.defaultComponentDir))
    throw new DesignError('missing_reference', 'Default component directory must be connected to the project');
  const designSystemRoot = typeof designSystemRootInput === 'function' ? await designSystemRootInput(manifest) : designSystemRootInput;
  await read('design.lock.json', designLockSchema);
  for (const declared of [...manifest.sourceRoots, ...manifest.assetRoots, ...localComponentDirs(manifest.componentDirs)]) {
    await resolveProjectPath(root, declared, { budget, designSystemRoot });
    if (declared === 'exports' || declared.startsWith('exports/')) throw new DesignError('forbidden_path', 'Export output cannot be declared as a source input', {path:declared});
  }
  const topology: ProjectTopology = { canvases: [], pages: [], artboards: [] };
  const components: LoadedProject['components'] = [];
  const diagnostics: Diagnostic[] = [];
  const ids = new Set<string>([manifest.projectId]);
  const paths = new Set<string>();
  const add = (id: string, filename: string): void => {
    budget?.nodes();
    if (ids.has(id)) throw new DesignError('duplicate_id', `Duplicate stable ID: ${id}`, { path: filename, targetId: id });
    if (paths.has(filename)) throw new DesignError('duplicate_id', 'The same descriptor is referenced twice', { path: filename });
    ids.add(id); paths.add(filename);
  };
  for (const canvasPath of manifest.canvases) {
    const canvas = await read(canvasPath, canvasSchema); add(canvas.id, canvasPath); topology.canvases.push({ path: canvasPath, value: canvas });
    for (const pagePath of canvas.pagePaths) {
      const page = await read(pagePath, pageSchema); add(page.id, pagePath);
      if (page.canvasId !== canvas.id) throw new DesignError('missing_reference', 'Page canvasId does not match its parent', { path: pagePath });
      topology.pages.push({ path: pagePath, value: page });
      const readBoard = async (path: string) => {
        const board = await read(path, artboardSchema);
        if (board.pageId !== page.id) throw new DesignError('missing_reference', 'Artboard pageId does not match its parent', { path });
        await requireFile(root, board.entrypoint.path, budget, designSystemRoot);
        if (board.scenario.fixturePath) await requireFile(root, board.scenario.fixturePath, budget, designSystemRoot);
        return { path, value: board };
      };
      const width = budget ? 1 : 16;
      for (let offset = 0; offset < page.artboardPaths.length; offset += width) {
        const boards = await Promise.all(page.artboardPaths.slice(offset, offset + width).map(readBoard));
        for (const board of boards) { add(board.value.id, board.path); topology.artboards.push(board); }
      }
    }
  }
  let system: System | undefined;
  try {
    system = await read(manifest.designSystem, systemSchema, designSystemRoot); add(system.id, manifest.designSystem);
    for (const filename of Object.values(system.tokens)) await requireFile(root, filename, budget, designSystemRoot);
    for (const rule of Object.values(system.rules)) await requireFile(root, rule.path, budget, designSystemRoot);
  } catch (error) {
    if (error instanceof DesignError && error.code === 'missing_reference') diagnostics.push({ code: 'incomplete_system', message: error.message, severity: 'warning', path: manifest.designSystem }); else throw error;
  }
  const componentRoot = await resolveProjectPath(root, manifest.components, { budget });
  try {
    for (const child of await projectEntries(componentRoot, budget)) {
      if (child.isSymbolicLink()) throw new DesignError('symlink_escape', 'Symlinked components are unsupported');
      if (!child.isDirectory() || child.name.startsWith('.')) continue;
      const filename = `${manifest.components}/${child.name}/component.json`;
      const component = await read(filename, componentSchema); add(component.id, filename);
      await requireFile(root, component.source.path, budget, designSystemRoot); await requireFile(root, component.readme, budget, designSystemRoot);
      for (const example of component.examples) { add(example.id, `${filename}#${example.id}`); if (example.entrypoint) await requireFile(root, example.entrypoint.path, budget, designSystemRoot); if (example.artboardId && !topology.artboards.some((a) => a.value.id === example.artboardId)) diagnostics.push({code:'missing_example_target',message:'Component example target was removed; source and history are preserved',severity:'warning',path:filename,targetId:example.artboardId}); }
      components.push({ path: filename, value: component });
    }
  } catch (error) { if (isMissing(error)) diagnostics.push({ code: 'incomplete_system', message: 'Shared component library is missing', severity: 'warning', path: manifest.components }); else throw error; }
  const componentIds = new Set(components.map(entry => entry.value.id));
  for (const component of components) for (const base of component.value.baseComponentIds) if (!componentIds.has(base)) throw new DesignError('missing_reference', 'Unknown base component', { path: component.path, targetId: base });
  return { manifest, topology, system, components, diagnostics };
}
async function requireFile(root: string, relative: string, budget?: ProjectReadBudget, designSystemRoot?: string): Promise<void> { try { if (budget) await readProjectBytes(root, relative, false, undefined, budget, designSystemRoot); else await assertProjectFile(root, relative, designSystemRoot); } catch (error) { if (isMissing(error)) throw new DesignError('missing_reference', `Referenced file is missing: ${relative}`, { path: relative }); throw error; } }
export async function getTopology(workspace: WorkspaceService, workingCopyId: string, revision?: string): Promise<ProjectTopology> {
  const read = async <T>(p: string, schema: z.ZodType<T>): Promise<T> => parseDescriptor(JSON.parse((await workspace.readFile(workingCopyId, p, revision)).content) as unknown, p, schema);
  const manifest = await read('design.manifest.json', manifestSchema);
  const result: ProjectTopology = { canvases: [], pages: [], artboards: [] };
  for (const p of manifest.canvases) { const value = await read(p, canvasSchema); result.canvases.push({ path: p, value }); for (const pp of value.pagePaths) { const page = await read(pp, pageSchema); result.pages.push({ path: pp, value: page }); for (const ap of page.artboardPaths) result.artboards.push({ path: ap, value: await read(ap, artboardSchema) }); } }
  return result;
}
export function descriptorText(value: unknown): string { return jsonText(value); }
