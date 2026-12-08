import { DesignError } from '../contracts/common.js';
import type { ContextResult, OperationInput } from '../contracts/operations.js';
import type { ImplementationSelection, NativeSourceRef } from '../contracts/context-read.types.js';
import { canvasSchema, pageSchema, type WorkspaceService } from '../contracts/project.js';
import { systemSchema } from '../contracts/system.js';
import type { PublicationMetadata } from '../contracts/publication.types.js';
import type { RendererService } from '../contracts/render.js';
import type { DesignService } from '../system/index.js';
import { parseDescriptor } from '../project/format.js';
import { manifestSchema } from '../contracts/project.js';
import { localComponentDirs } from '../contracts/project-component-dirs.js';
import { collectRenderClosure, readRenderSelection } from '../render/inputs.js';
import { renderClosureIncludes } from '../render/closure-membership.js';
import { sourceMimeType } from '../contracts/source-mime.js';
import { contextScope, sourceContinuation, sourceCursor } from './context-cursor.js';
import { selectContext } from './context-selection.js';
import { fitsContext, fullSourceChunk, sourcePageContext, sourceReference } from './context-source.js';

export async function pinnedContext(workspace: WorkspaceService, design: DesignService, renderer: RendererService, input: OperationInput<'design_get_context'>, publication?: PublicationMetadata): Promise<ContextResult> {
 const request = contextScope(input), cursor = sourceContinuation(input), start = cursor?.offset ?? 0;
 const chunkPath = request.read === 'chunk' && !input.selector && !input.section ? input.paths?.[0] : undefined;
 const sourceChunk = chunkPath && input.artboardId ? { path: chunkPath, artboardId: input.artboardId } : undefined;
 const registered = (await workspace.listWorkingCopies()).find(entry => entry.workingCopyId === input.workingCopyId);
 if (!registered) throw new DesignError('project_not_registered', 'Open this working copy before reading source');
 const reader = await workspace.openSnapshot(input.workingCopyId, request.contentRevision, { requireSaved: true, lease: !publication, sourceChunk });
 const scope = { ...request, visibilityVersion: sourceChunk ? reader.visibilityVersion : undefined };
 if (cursor && cursor.visibilityVersion !== scope.visibilityVersion) {
  throw new DesignError('visibility_conflict', 'Project visibility changed. Start a new source query.');
 }
 const manifest = parseDescriptor(JSON.parse((await reader.readFile('design.manifest.json')).content), 'design.manifest.json', manifestSchema);
 if (manifest.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved manifest differs from the registered project');
 const roles = new Map<string, NativeSourceRef['role']>();
 let selection: ImplementationSelection | undefined;
 if (input.artboardId) {
  const selected = await readRenderSelection(reader, input.artboardId);
  for (const path of selected.metadata.keys()) roles.set(path, 'descriptor');
  const canvasPath = manifest.canvases.find(path => selected.metadata.has(path));
  if (!canvasPath) throw new DesignError('missing_reference', 'Selected canvas descriptor is missing');
  const canvas = canvasSchema.parse(JSON.parse((await reader.readFile(canvasPath)).content));
  const pagePath = canvas.pagePaths.find(path => selected.metadata.has(path));
  if (!pagePath) throw new DesignError('missing_reference', 'Selected page descriptor is missing');
  const page = pageSchema.parse(JSON.parse((await reader.readFile(pagePath)).content));
  const board = selected.artboard, initial = [board.entrypoint.path, ...(board.scenario.fixturePath ? [board.scenario.fixturePath] : [])];
  const system = systemSchema.parse(JSON.parse((await reader.readFile(manifest.designSystem)).content));
  roles.set(manifest.designSystem, 'system');
  for (const path of Object.values(system.tokens)) roles.set(path, 'token');
  for (const rule of Object.values(system.rules)) roles.set(rule.path, 'rule');
  const componentDirs = localComponentDirs(manifest.componentDirs);
  if (chunkPath) {
   if (!roles.has(chunkPath) && await renderClosureIncludes(reader, initial, chunkPath, componentDirs)) roles.set(chunkPath, 'source');
  } else {
   for (const path of (await collectRenderClosure(reader, initial, componentDirs)).keys()) {
    if (!roles.has(path)) roles.set(path, /^(?:image\/|font\/)/.test(sourceMimeType(path)) ? 'asset' : 'source');
   }
  }
  selection = {
   canvas: { id: canvas.id, name: canvas.name, path: canvasPath }, page: { id: page.id, name: page.name, path: pagePath }, artboard: board,
   render: { theme: board.theme, scenario: board.scenario.id, viewport: board.viewport, entrypoint: board.entrypoint, ...(board.scenario.fixturePath ? { fixturePath: board.scenario.fixturePath } : {}) },
   system: { path: manifest.designSystem, tokenPaths: Object.values(system.tokens), rulePaths: Object.values(system.rules).map(rule => rule.path), componentRoot: manifest.components },
  };
 } else for (const file of reader.record.files) roles.set(file.path, 'source');
 if (input.paths) for (const path of input.paths) if (!roles.has(path)) throw new DesignError('missing_reference', 'Requested file is outside the saved revision or selected dependency scope');
 const paths = [...roles.keys()].filter(path => !input.paths || input.paths.includes(path)).sort((a, b) => {
  const entrypoint = selection?.artboard.entrypoint.path;
  return a === entrypoint ? -1 : b === entrypoint ? 1 : a < b ? -1 : a > b ? 1 : 0;
 });
 const guide = await design.getGuideIdentity();
 const warning = { code: 'selected_source_verification', message: 'Saved manifest and consumed members are verified; known counts returned references. Dynamic/external dependencies, used tokens, React mappings and responsive behavior remain unknown. No full-project audit.', severity: 'warning' as const };
 const base: ContextResult = {
  projectId: registered.projectId, workingCopyId: input.workingCopyId, contentRevision: scope.contentRevision, requestedRevision: scope.contentRevision,
  manifest, guide, skillVersions: { 'helpra-design': guide.version, 'helpra-design-system': '1.0.0' },
  coverage: { complete: false, known: 0, unknown: 1, warnings: [warning] }, warnings: [warning],
  readMode: input.detail === 'implementation' ? 'implementation' : scope.read,
  verification: { scope: input.artboardId ? 'selected-closure' : 'requested-files', fullProjectAudit: false, supportedDependencyClosure: Boolean(input.artboardId), dynamicDependencies: 'unknown', externalDependencies: 'unknown', usedTokens: 'unknown', reactMappings: 'unknown', responsiveBehavior: 'unknown' },
  ...(selection && input.detail === 'implementation' ? { selection } : {}), ...(publication ? { publication } : {}),
 };
 if (input.selector || input.section) {
  const path = paths[0];
  if (!path) throw new DesignError('missing_reference', 'Selected source file is not included in the saved revision');
  return selectContext({ ...base, coverage: { ...base.coverage, known: 1 } }, input, path, await reader.readBytes(path));
 }
 if (scope.read === 'chunk' || scope.read === 'full') {
  const path = paths[0];
  if (!path || paths.length !== 1) throw new DesignError('invalid_input', 'Choose exactly one source file');
  const selected = { ...base, coverage: { ...base.coverage, known: 1 } };
  if (scope.read === 'chunk') return sourcePageContext(selected, scope, reader, path, start);
  if (input.cursor) throw new DesignError('invalid_input', 'Full source reads do not accept a chunk cursor');
  const bytes = await reader.readBytes(path);
  const reference = await sourceReference(reader, renderer, input.workingCopyId, path, roles.get(path) ?? 'source', bytes);
  return fullSourceChunk(selected, reference, bytes);
 }
 if (start >= paths.length && (input.cursor || paths.length)) throw new DesignError('invalid_input', 'Reference cursor is outside the source inventory');
 const sources: NativeSourceRef[] = [], limit = input.limit ?? 8;
 const result = (): ContextResult => ({ ...base, coverage: { ...base.coverage, known: sources.length }, sources, total: paths.length, ...(start + sources.length < paths.length ? { nextCursor: sourceCursor(scope, start + sources.length) } : {}) });
 for (const path of paths.slice(start, start + limit)) {
  sources.push(await sourceReference(reader, renderer, input.workingCopyId, path, roles.get(path) ?? 'source'));
  if (!fitsContext(result(), 12 * 1024)) { sources.pop(); break; }
 }
 if ((!sources.length && paths.length) || !fitsContext(result(), 12 * 1024)) throw new DesignError('resource_limit', 'Selected metadata exceeds the compact context budget');
 return result();
}
