import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { z } from 'zod';
import { DesignError, idSchema, relativePathSchema } from '../contracts/common.js';
import { projectNameKey, projectSlugSchema, type archiveProjectInputSchema, type cloneProjectInputSchema, type createProjectInputSchema, type restoreArchivedProjectInputSchema } from '../contracts/managed-project.js';
import { graphSidecarSchema } from '../contracts/graph.schemas.js';
import { artboardPresets } from '../contracts/artboard-topology.js';
import { DEFAULT_ARTBOARD_BORDER_RADIUS } from '../contracts/artboard-appearance.js';
import type { Manifest } from '../contracts/project.js';
import type { ProjectWorkspace } from './workspace.js';
import { createDemoProject, createSkeleton } from './demo.js';
import { validateComponentDirs } from './project-component-dirs.js';
import { atomicProjectWrite, hashBytes, isMissing, jsonText, readProjectBytes, resolveProjectPath, validateCanonicalDirectory } from './paths.js';
import { acquireSourceLock } from './locks.js';
import { recoverTransactions, serializeSourceWrite } from './transactions.js';
import { emptyArtboardSource } from './artboard-source.js';
import { seedInitialCanvas } from './initial-canvas.js';
import { cloneRepository } from './git.js';
import { readDescriptor, readSnapshotTopology } from './snapshot-topology.js';
import { writeClonedApprovals } from './approval-state.js';
import { workspaceApprovals } from './workflow/projection.js';
import { manifestSchema } from '../contracts/project.js';
import { defaultSystemTheme, systemThemeIds } from '../system/theme-layers.js';

const exists = (filename: string) => lstat(filename).catch(error => {
  if (isMissing(error)) return undefined;
  throw error;
});
const ARCHIVE_RETENTION = 30 * 24 * 60 * 60 * 1000;
const archiveSchema = z.strictObject({
  trashId: idSchema, projectId: idSchema, workingCopyId: idSchema, slug: projectSlugSchema,
  designSubdir: relativePathSchema.optional(), archivedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
});
type Archive = z.infer<typeof archiveSchema>;

export function portableProject({ rootPath: _root, ...context }: Awaited<ReturnType<ProjectWorkspace['openProject']>>) {
  return { ...context, ...(context.manifest.designSystemRef ? { designSystemRef: context.manifest.designSystemRef } : {}),
    componentDirs: context.manifest.componentDirs ?? [] };
}

export class ManagedProjects {
  constructor(private readonly workspace: ProjectWorkspace) {}

  private async root(kind: 'projects' | 'trash') {
    const base = await validateCanonicalDirectory(this.workspace.workspaceRoot);
    const relative = kind === 'projects' ? 'projects' : 'state/trash/projects';
    const directory = await resolveProjectPath(base, relative, { internal: true, createParents: true });
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return validateCanonicalDirectory(directory);
  }

  private async destination(slug: string, stage: (root: string) => Promise<string | undefined>) {
    const projects = await this.root('projects');
    const target = await resolveProjectPath(projects, slug);
    const staging = await resolveProjectPath(projects, `.staging-${randomUUID()}`, { internal: true });
    const release = await acquireSourceLock(projects, `.leases/${slug}.lock`);
    try {
      if (await exists(target)) throw new DesignError('source_conflict', 'A project with this slug already exists');
      await mkdir(staging, { mode: 0o700 });
      const subdir = await stage(staging);
      if (await exists(target)) throw new DesignError('source_conflict', 'Destination already exists');
      await rename(staging, target);
      try {
        return portableProject(await this.workspace.openProject({ rootPath: subdir ? path.join(target, subdir) : target }));
      } catch (error) {
        await rename(target, staging);
        throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
      await release();
    }
  }

  async create(input: z.output<typeof createProjectInputSchema>) {
    const projects = await this.root('projects');
    return serializeSourceWrite(projects, () => this.createInProjects(input, projects));
  }

  private async createInProjects(input: z.output<typeof createProjectInputSchema>, projects: string) {
    const slug = input.slug ?? slugFor(input.name, input.operationId);
    const target = await resolveProjectPath(projects, slug);
    const fingerprint = hashBytes(JSON.stringify(input));
    const marker = '.system/local/project-creation.json';
    if (await exists(target)) {
      const saved = await readProjectBytes(target, marker, true).catch(() => undefined);
      if (saved?.toString() === fingerprint) return portableProject(await this.workspace.openProject({ rootPath: target }));
    }
    const name = projectNameKey(input.name);
    if ((await this.workspace.listWorkingCopies()).some(copy => copy.name && projectNameKey(copy.name) === name)) {
      throw new DesignError('project_name_conflict', 'A project with this name already exists.');
    }
    return this.destination(slug, async root => {
      const system = input.designSystemId
        ? (await this.workspace.resolveRegisteredDesignSystem(input.designSystemId)).system : undefined;
      const initialThemes = input.initialThemes ?? [defaultSystemTheme(system)];
      if (system && initialThemes.some(theme => !systemThemeIds(system).includes(theme))) {
        throw new DesignError('invalid_input', 'The initial artboard theme is unavailable in this design system');
      }
      if (system && input.template === 'demo' && !systemThemeIds(system).includes('light')) {
        throw new DesignError('invalid_input', 'The demo template requires a light theme; use the starter template for custom themes');
      }
      if (input.template === 'demo') await createDemoProject(root);
      else await createSkeleton(root, input.name, await this.workspace.skeletonOptions(input.designSystemId));
      const manifest = manifestSchema.parse(JSON.parse((await readProjectBytes(root, 'design.manifest.json')).toString()));
      manifest.projectId = `project-${randomUUID()}`;
      manifest.name = input.name;
      manifest.description = input.description;
      if (input.template === 'demo' && input.designSystemId) {
        const options = await this.workspace.skeletonOptions(input.designSystemId);
        manifest.designSystemRef = options?.designSystemRef;
        if (options?.designSystemPin) {
          const lock = JSON.parse((await readProjectBytes(root, 'design.lock.json')).toString()) as Record<string, unknown>;
          await atomicProjectWrite(root, 'design.lock.json', jsonText({ ...lock, designSystem: options.designSystemPin }));
        }
      }
      manifest.componentDirs = input.componentDirs ?? [];
      await validateComponentDirs(root, manifest.componentDirs);
      if (input.template !== 'demo') {
        await seedInitialCanvas(root, manifest, {
          name: input.initialCanvasName, artboards: input.template === 'starter'
            ? pageId => seedStarterArtboards(root, manifest, pageId, initialThemes) : undefined,
        });
      }
      await atomicProjectWrite(root, 'design.manifest.json', jsonText(manifest));
      await atomicProjectWrite(root, marker, fingerprint, true);
      return undefined;
    });
  }

  async clone(input: Exclude<z.output<typeof cloneProjectInputSchema>, { destination: string }>) {
    return this.destination(input.slug, async root => {
      if ('repository' in input) {
        // Open the cloned design from the same subdirectory after the checkout moves.
        await cloneRepository({ ...input, destination: root }, { portable: true });
        return input.designSubdir;
      }
      const reader = await this.workspace.openSnapshot(input.sourceWorkingCopyId, undefined, { readOnly: true });
      const source = (await this.workspace.listWorkingCopies()).find(copy => copy.workingCopyId === input.sourceWorkingCopyId);
      if (!source) throw new DesignError('project_not_registered', 'Unknown source working copy');
      const { manifest, topology } = await readSnapshotTopology(reader);
      const { state: review } = await workspaceApprovals(this.workspace, input.sourceWorkingCopyId, source.rootPath);
      manifest.projectId = `project-${randomUUID()}`;
      const replacements = new Map([['design.manifest.json', jsonText(manifest)]]);
      // Review bytes stay in the source working copy, so its attachment IDs cannot travel with the descriptors.
      for (const { path: filename, value: artboard } of topology.artboards) {
        if (!artboard.approval?.attachmentIds) continue;
        delete artboard.approval.attachmentIds;
        replacements.set(filename, jsonText(artboard));
      }
      for (const file of reader.record.files) {
        if (file.path === 'design.graph.json' || manifest.designSystemRef && file.path.startsWith('design-system/')) continue;
        await atomicProjectWrite(root, file.path, replacements.get(file.path) ?? await reader.readBytes(file.path));
      }
      if (reader.members.has('design.graph.json')) {
        const graph = await readDescriptor(reader, 'design.graph.json', graphSidecarSchema);
        graph.projectId = manifest.projectId;
        for (const item of [...Object.values(graph.nodes), ...graph.relations, ...graph.references]) {
          for (const evidence of item.evidence) {
            const replacement = replacements.get(evidence.path);
            if (replacement !== undefined) evidence.hash = hashBytes(replacement);
          }
        }
        await atomicProjectWrite(root, 'design.graph.json', jsonText(graph));
      }
      await writeClonedApprovals(root, review, topology);
      return undefined;
    });
  }

  async archive(input: z.output<typeof archiveProjectInputSchema>, acquireReview: () => Promise<(movedRoot?: string) => Promise<void>>): Promise<Archive> {
    const projects = await this.root('projects'), trash = await this.root('trash');
    const entry = (await this.workspace.listWorkingCopies()).find(copy => copy.workingCopyId === input.workingCopyId);
    if (!entry) throw new DesignError('project_not_registered', 'Unknown project');
    const [slug, ...subdirParts] = path.relative(projects, entry.rootPath).split(path.sep);
    const designSubdir = subdirParts.join('/') || undefined;
    if (!slug || !projectSlugSchema.safeParse(slug).success
      || designSubdir && (!relativePathSchema.safeParse(designSubdir).success || entry.gitRoot !== path.join(projects, slug))) {
      throw new DesignError('forbidden_path', 'Only managed project roots can be moved to the trash');
    }
    const source = await resolveProjectPath(projects, slug);
    const projectRoot = designSubdir ? await resolveProjectPath(source, designSubdir) : source;
    if (projectRoot !== entry.rootPath) throw new DesignError('source_conflict', 'Managed project root changed');
    return serializeSourceWrite(projectRoot, async () => {
      const release = await acquireSourceLock(projectRoot);
      let moved: string | undefined;
      let releaseReview: Awaited<ReturnType<typeof acquireReview>> | undefined;
      try {
        releaseReview = await acquireReview();
        await recoverTransactions(projectRoot);
        if ((await this.workspace.revision(input.workingCopyId)).contentRevision !== input.expectedRevision) {
          throw new DesignError('source_conflict', 'Project changed before archiving');
        }
        const now = Date.now(), trashId = `trash-${randomUUID()}`;
        const metadata = { trashId, projectId: entry.projectId, workingCopyId: entry.workingCopyId, slug, designSubdir, archivedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + ARCHIVE_RETENTION).toISOString() };
        const container = await resolveProjectPath(trash, trashId);
        await mkdir(container, { mode: 0o700 });
        await atomicProjectWrite(container, 'archive.json', jsonText(metadata));
        const archived = path.join(container, 'project');
        await rename(source, archived);
        moved = designSubdir ? path.join(archived, designSubdir) : archived;
        try { await this.workspace.removeProject(input.workingCopyId); }
        catch (error) { await rename(archived, source); moved = undefined; await this.workspace.openRestoredProject(projectRoot, input.workingCopyId); throw error; }
        return metadata;
      } finally {
        try { await releaseReview?.(moved); } finally { await release(moved); }
      }
    });
  }

  private async withArchive<T>(trashId: string, action: (archive: Archive, root: string, trash: string) => Promise<T>): Promise<T> {
    const trash = await this.root('trash');
    const root = await resolveProjectPath(trash, trashId);
    const release = await acquireSourceLock(trash, `.leases/${trashId}.lock`);
    try {
      if (!(await exists(root))?.isDirectory()) throw new DesignError('missing_reference', 'Archived project was not found');
      const meta = archiveSchema.parse(JSON.parse((await readProjectBytes(root, 'archive.json')).toString()));
      if (meta.trashId !== trashId) throw new DesignError('source_conflict', 'Archive identity changed');
      return await action(meta, root, trash);
    } finally { await release(); }
  }

  async restore(input: z.output<typeof restoreArchivedProjectInputSchema>) {
    const projects = await this.root('projects');
    return this.withArchive(input.trashId, async (archive, root) => {
      if (Date.parse(archive.expiresAt) <= Date.now()) throw new DesignError('invalid_input', 'Project restore window has expired');
      const slug = input.newSlug ?? archive.slug;
      const release = await acquireSourceLock(projects, `.leases/${slug}.lock`);
      try {
        const target = await resolveProjectPath(projects, slug);
        if (await exists(target)) throw new DesignError('source_conflict', 'Restore slug is already in use');
        const archived = await resolveProjectPath(root, 'project');
        await rename(archived, target);
        try {
          const projectRoot = archive.designSubdir ? await resolveProjectPath(target, archive.designSubdir) : target;
          const restored = await this.workspace.openRestoredProject(projectRoot, archive.workingCopyId);
          await rm(root, { recursive: true, force: true });
          return portableProject(restored);
        } catch (error) {
          await rename(target, archived);
          throw error;
        }
      } finally { await release(); }
    });
  }

  async purge(trashId: string) {
    return this.withArchive(trashId, async (_, root) => {
      await rm(root, { recursive: true, force: false });
      return { purged: true, trashId };
    });
  }
}

function slugFor(name: string, operationId: string) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
  return `${base.replace(/-$/, '') || 'project'}-${hashBytes(operationId).slice(7, 15)}`;
}

async function seedStarterArtboards(root: string, manifest: Manifest, pageId: string, themes: string[]) {
  const artboardPaths: string[] = [];
  for (const [order, theme] of [...new Set(themes)].entries()) {
    const id = `artboard-${randomUUID()}`;
    const created = emptyArtboardSource(manifest, id);
    for (const change of created.changes) if (change.content !== null) await atomicProjectWrite(root, change.path, change.content);
    const filename = `canvases/main/pages/main/artboards/${id}/artboard.json`;
    await atomicProjectWrite(root, filename, jsonText({ schemaVersion: 1, id, pageId, name: 'Новый макет', order,
      position: { x: order * (artboardPresets.desktop.width + 120), y: 0 }, viewport: artboardPresets.desktop,
      theme, borderRadius: DEFAULT_ARTBOARD_BORDER_RADIUS, scenario: { id: 'default' }, entrypoint: created.entrypoint }));
    artboardPaths.push(filename);
  }
  return artboardPaths;
}
