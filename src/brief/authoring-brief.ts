import { z } from 'zod';
import type { ProjectBriefOptions, AuthoringProjectBrief } from '../contracts/project-brief.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { RendererService } from '../contracts/render.js';
import { DesignError } from '../contracts/common.js';
import { componentSchema, systemSchema } from '../contracts/system.js';
import { readSnapshotDesignSystemSkill } from '../project/design-system-skill.js';
import { registeredSnapshot } from '../project/registered-snapshot.js';
import { readDescriptor, readSnapshotTopology } from '../project/snapshot-topology.js';
import { projectComponentDirs } from '../project/project-component-dirs.js';
import { SearchBudget } from '../search/budget.js';
import { readBriefDocuments, readBriefTokens } from './authoring-system.js';
import { declaredProps, documentedProps } from './component-props.js';
import { MAX_REFERENCE_IMAGES } from '../contracts/project-brief.js';

const systemComponent = z.object({ name: z.string(), variants: z.array(z.string()).optional() });
const canonical = z.object({ manifest: z.string().optional(), tokens: z.string().optional() });

export async function getAuthoringBrief(workspace: WorkspaceService, renderer: RendererService, input: ProjectBriefOptions, pin?: string, useShared = true, onRevision?: (revision: string) => void): Promise<AuthoringProjectBrief> {
  const budget = new SearchBudget();
  const { reader, registered } = await registeredSnapshot(workspace, input.workingCopyId, pin, budget, { readOnly: true });
  const contentRevision = reader.record.contentRevision;
  onRevision?.(contentRevision);
  const { manifest, topology } = await readSnapshotTopology(reader, budget);
  if (manifest.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved project differs from registered identity');
  const system = await readDescriptor(reader, manifest.designSystem, systemSchema, budget);
  const source = canonical.parse(system.extensions?.canonical ?? {});
  const tokens = await readBriefTokens(reader, system, source.tokens);
  const skill = await readSnapshotDesignSystemSkill(workspace, reader, input.workingCopyId);
  const documents = await readBriefDocuments(reader, system, skill);
  const read = async (path: string) => ({ path, content: (await reader.readFile(path)).content });
  const components: AuthoringProjectBrief['components'] = { designSystem: [], project: [] };
  const componentFiles = reader.record.files.filter(file => /^(?:design-system\/)?components\/[^/]+\/component\.json$/.test(file.path));
  for (const { path } of componentFiles) {
    const component = await readDescriptor(reader, path, componentSchema, budget);
    components.designSystem.push({ name: component.name, path: component.source.path,
      variants: Object.keys(component.variants), props: [...new Set(Object.values(component.variants).flatMap(variant => Object.keys(variant.props ?? {})))] });
  }
  const canonicalPath = source.manifest ?? 'design-system/manifest.json';
  if (canonicalPath.startsWith('design-system/') && reader.members.has(canonicalPath)) {
    const { components: declared } = z.object({ components: z.array(systemComponent).optional() }).parse(JSON.parse((await read(canonicalPath)).content));
    for (const entry of declared ?? []) {
      const prefix = `design-system/components/${entry.name}/`;
      const file = reader.record.files.find(item => item.path === prefix + 'preview.html') ?? reader.record.files.find(item => item.path.startsWith(prefix));
      if (file && !components.designSystem.some(component => component.name === entry.name)) {
        const readme = prefix + 'README.md';
        const declared = reader.members.has(readme) ? documentedProps((await read(readme)).content) : { props: [], variants: [] };
        components.designSystem.push({ name: entry.name, path: file.path, variants: entry.variants ?? declared.variants, props: declared.props });
      }
    }
  }
  const dirs = await projectComponentDirs(reader, manifest, reader.record.files.length, useShared ? workspace : undefined,
    { workingCopyId: input.workingCopyId, contentRevision: pin });
  const included = new Set<string>();
  for (const dir of dirs.projectComponentDirs) {
    if (dir.kind !== 'project_relative') continue;
    for (const component of dir.components) {
      const path = dir.relativePath + '/' + component.virtualPath.slice(dir.virtualWritePrefix.length);
      if (included.has(path)) continue;
      included.add(path);
      const props = component.exports.length ? declaredProps(path, (await read(path)).content, component.exports) : [];
      components.project.push({ name: component.name, path, exports: component.exports, props });
    }
  }
  const pages = new Map(topology.pages.map(({ value }) => [value.id, value]));
  const references = topology.artboards.flatMap(({ value: board }) => {
    const page = pages.get(board.pageId);
    if (!board.reference?.enabled || !page) return [];
    const priority = Number(page.canvasId === input.canvasId) + 2 * Number(page.id === input.pageId);
    return [{ board, page, updatedAt: board.reference.updatedAt ?? '', priority }];
  }).sort((a, b) => b.priority - a.priority || b.updatedAt.localeCompare(a.updatedAt) || a.board.id.localeCompare(b.board.id));
  const referenceScreens: AuthoringProjectBrief['referenceScreens'] = [];
  const maximum = Math.min(input.maxReferenceImages, MAX_REFERENCE_IMAGES);
  if (maximum && references.length && !reader.record.available && !skill.skillDiagnostic) await workspace.ensureSnapshot(input.workingCopyId, contentRevision);
  async function captureReference({ board, page }: (typeof references)[number]): Promise<AuthoringProjectBrief['referenceScreens'][number] | undefined> {
    try {
      const capture = await renderer.captureArtboard({ workingCopyId: input.workingCopyId, contentRevision, artboardId: board.id, fullPage: false });
      return { artboardId: board.id, name: board.name, theme: board.theme, width: capture.width, height: capture.height,
        canvasId: page.canvasId, pageId: page.id, resource: capture.resource, captureId: capture.id };
    } catch (error) {
      if (!(error instanceof DesignError) || !['capture_unavailable', 'resource_limit'].includes(error.code)) throw error;
    }
  }
  const selected = references.slice(0, maximum);
  const concurrency = useShared ? 2 : 1;
  for (let offset = 0; offset < selected.length; offset += concurrency) {
    const batch = await Promise.allSettled(selected.slice(offset, offset + concurrency).map(captureReference));
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value) referenceScreens.push(result.value);
    }
  }
  const photographed = new Set(referenceScreens.map(screen => screen.artboardId));
  const remainingReferenceIds = references.flatMap(({ board }) => photographed.has(board.id) ? [] : [board.id]);
  return { view: 'authoring', project: { projectId: manifest.projectId, workingCopyId: input.workingCopyId, name: manifest.name, contentRevision },
    designSystem: { id: system.id, name: system.name, ...tokens, ...documents, ...skill },
    components, componentDirs: dirs.componentDirs, projectComponentDirs: dirs.projectComponentDirs, referenceScreens, remainingReferenceIds };
}
