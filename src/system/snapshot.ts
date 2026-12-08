import { MAX_DOCUMENT_BYTES, SNAPSHOT_SKILL_PATH } from '../contracts/design-system-skill.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { z } from 'zod';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { artboardSchema, canvasSchema, manifestSchema, pageSchema, type Manifest, type ProjectTopology, type WorkspaceService } from '../contracts/project.js';
import { componentSchema, systemSchema, type Component, type System } from '../contracts/system.js';
import { verifyProjectScreens } from '../project/screen-policy.js';
import { tryAutomaticSnapshot } from '../project/snapshot-capacity.js';
import { buildUsageIndex } from './usage-index.js';
import { compileDesignTokens, type SourceFiles } from './tokens.js';
import { oversizedMetadataRules } from './rules.js';

export interface DesignSnapshot { projectId: string; workingCopyId: string; contentRevision: string; files: SourceFiles; manifest: Manifest; system?: System; components: Component[]; componentPaths: Record<string, string>; topology: ProjectTopology; diagnostics: Diagnostic[]; omittedRules: ReadonlySet<string> }

export async function readDesignSnapshot(workspace: WorkspaceService, workingCopyId: string, revision?: string, options: { requireSaved?: boolean; verifyScreenSources?: boolean; boundedMetadata?: boolean } = {}): Promise<DesignSnapshot> {
  const registered = (await workspace.listWorkingCopies()).find((entry) => entry.workingCopyId === workingCopyId);
  if (!registered) throw new DesignError('missing_reference', 'Working copy is no longer registered');
  const current = revision ?? (await workspace.revision(workingCopyId)).contentRevision;
  if (options.requireSaved) await workspace.getSnapshot(workingCopyId, current);
  else if (options.boundedMetadata) await tryAutomaticSnapshot(workspace, workingCopyId, current, undefined, true);
  else await workspace.ensureSnapshot(workingCopyId, current);
  const reader = await workspace.openSnapshot(workingCopyId, current, { requireSaved: options.requireSaved, readOnly: true });
  const snapshot = await designSnapshotFromReader(reader, workingCopyId, registered.projectId, options);
  if (options.verifyScreenSources) {
    try { await verifyProjectScreens(reader, snapshot.manifest, snapshot.topology); }
    catch (error) {
      if (!(error instanceof DesignError)) throw error;
      const detail = error.details;
      const file = detail && typeof detail === 'object' && 'path' in detail ? detail.path : undefined;
      snapshot.diagnostics.push({ code: error.code, message: error.message, severity: 'error', ...(typeof file === 'string' && { path: file }) });
    }
  }
  return snapshot;
}

export async function designSnapshotFromReader(reader: SnapshotReader, workingCopyId: string, projectId: string,
  { boundedMetadata = false } = {}): Promise<DesignSnapshot> {
  const skipSkill = boundedMetadata && (reader.members.get(SNAPSHOT_SKILL_PATH)?.size ?? 0) > MAX_DOCUMENT_BYTES;
  const snapshot = reader.record;
  const contents: Record<string, string> = {};
  const loadText = async (file: string) => {
    if (reader.members.has(file)) contents[file] = /\.(?:json|md|html?|[cm]?[jt]sx?|css|svg|txt)$/.test(file) ? (await reader.readFile(file)).content : '';
  };
  const files: SourceFiles = contents;
  const diagnostics: Diagnostic[] = [];
  const parse = <T>(file: string, schema: z.ZodType<T>): T | undefined => {
    const content = files[file];
    if (content === undefined) { diagnostics.push({ code: 'missing_reference', message: 'Descriptor file is missing', severity: 'error', path: file }); return undefined; }
    let json: unknown;
    try { json = JSON.parse(content); } catch { diagnostics.push({ code: 'invalid_input', message: 'Descriptor is invalid JSON', severity: 'error', path: file }); return undefined; }
    const result = schema.safeParse(json);
    if (result.success) return result.data;
    diagnostics.push(...result.error.issues.map(issue => ({ code: 'invalid_input', message: issue.message, severity: 'error' as const, path: file, pointer: issue.path.join('.') })));
    return undefined;
  };
  await loadText('design.manifest.json');
  const manifest = parse('design.manifest.json', manifestSchema);
  if (!manifest) throw new DesignError('invalid_input', 'The saved project manifest is missing or invalid', { diagnostics });
  if (manifest.projectId !== projectId) throw new DesignError('source_conflict', 'Manifest projectId differs from the registered working copy');
  await loadText(manifest.designSystem);
  const system = parse(manifest.designSystem, systemSchema);
  const omittedRules = boundedMetadata ? oversizedMetadataRules(system, reader) : new Set<string>();
  for (let offset = 0; offset < snapshot.files.length; offset += 16) {
    await Promise.all(snapshot.files.slice(offset, offset + 16).map(async ({ path }) => {
      if (Object.hasOwn(contents, path)) return;
      if (omittedRules.has(path) || skipSkill && path === SNAPSHOT_SKILL_PATH) contents[path] = '';
      else await loadText(path);
    }));
  }
  const components: Component[] = [];
  const componentPaths: Record<string, string> = {};
  const topology: ProjectTopology = { canvases: [], pages: [], artboards: [] };
  for (const file of Object.keys(files)) {
    if (file.startsWith(`${manifest.components}/`) && file.endsWith('/component.json')) { const value = parse(file, componentSchema); if (value) { components.push(value); componentPaths[value.id] = file; } }
  }
  for (const canvasPath of manifest.canvases) {
    const canvas = parse(canvasPath, canvasSchema);
    if (!canvas) continue;
    topology.canvases.push({ path: canvasPath, value: canvas });
    for (const pagePath of canvas.pagePaths) {
      const page = parse(pagePath, pageSchema);
      if (!page) continue;
      topology.pages.push({ path: pagePath, value: page });
      if (page.canvasId !== canvas.id) diagnostics.push({ code: 'missing_reference', message: 'Page belongs to a different canvas', severity: 'error', path: pagePath });
      for (const artboardPath of page.artboardPaths) {
        const artboard = parse(artboardPath, artboardSchema);
        if (!artboard) continue;
        topology.artboards.push({ path: artboardPath, value: artboard });
        if (artboard.pageId !== page.id) diagnostics.push({ code: 'missing_reference', message: 'Artboard belongs to a different page', severity: 'error', path: artboardPath });
      }
    }
  }
  const seen = new Set<string>();
  for (const item of [...components, ...topology.canvases.map(item => item.value), ...topology.pages.map(item => item.value), ...topology.artboards.map(item => item.value)]) {
    if (seen.has(item.id)) diagnostics.push({ code: 'duplicate_id', message: 'Descriptor ID is used more than once', severity: 'error', targetId: item.id });
    seen.add(item.id);
  }
  return { projectId: manifest.projectId, workingCopyId, contentRevision: snapshot.contentRevision, files, manifest, system, components, componentPaths, topology, diagnostics, omittedRules };
}

export function requireSystem(snapshot: Pick<DesignSnapshot, 'system' | 'diagnostics'>): System {
  if (!snapshot.system) throw new DesignError('invalid_input', 'The project design system is missing or invalid', { diagnostics: snapshot.diagnostics });
  return snapshot.system;
}

export function indexSnapshot(snapshot: DesignSnapshot) {
  const tokenBuild = snapshot.system ? compileDesignTokens(snapshot.system, snapshot.files) : undefined;
  const index = buildUsageIndex({ files: snapshot.files, components: snapshot.components, artboards: snapshot.topology.artboards.map(item => item.value), contentRevision: snapshot.contentRevision, tokens: allThemeTokens(tokenBuild) });
  return { tokenBuild, index };
}

export function allThemeTokens(build: ReturnType<typeof compileDesignTokens> | undefined) {
  return build ? Object.values(build.byTheme).flatMap(theme => theme.catalog) : [];
}
