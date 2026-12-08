import { createHash } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import type { operationSchemas, PortableProject } from '../../contracts/operations.js';
import { ManagedProjects, portableProject } from '../../project/managed-projects.js';
import { relativePathSchema } from '../../contracts/common.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { entryStat, validateCanonicalDirectory } from '../../project/paths.js';
import { forbidden, unavailableTarget } from './policy.js';
import type { ProjectTarget } from './project-protocol.js';
import type { AccessIndex, ResourceOwners } from './resource-owner.js';
import { displayManifest } from './result-dto.js';
import { ensurePrivateDirectory } from './private-storage.js';
import type { ExternalStore } from './store.js';
import type { Subject } from './subjects.js';

type Input<N extends keyof typeof operationSchemas> = z.output<(typeof operationSchemas)[N]>;

export const archiveRetention = 30 * 24 * 60 * 60_000;
type PurgedProject = Pick<ProjectTarget, 'projectKey' | 'workingCopyId'> & { trashId: string };

export class ProjectLifecycle {
  private readonly managed: ManagedProjects;
  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace, private readonly owners: ResourceOwners) {
    this.managed = new ManagedProjects(workspace);
  }

  async create(input: Input<'design_create_project'>, subject: Subject, index: AccessIndex) {
    const operationId = createHash('sha256').update(JSON.stringify([subject.userId, input.operationId])).digest('hex');
    const creatorRole = subject.defaultRole?.permissions.includes('projects.manage') ? subject.defaultRole.roleId
      : index.visible.find(row => row.permissions.includes('projects.manage'))?.roleId;
    if (subject.globalRole !== 'Admin' && !creatorRole) throw forbidden();
    const result = await this.managed.create({ ...input, operationId });
    return this.register(result, subject, creatorRole);
  }

  async clone(input: Input<'design_clone_project'>, subject: Subject, owner?: ProjectTarget) {
    if (!('sourceWorkingCopyId' in input)) throw forbidden();
    return this.register(await this.managed.clone(input), subject, owner?.roleId);
  }

  private async register(result: PortableProject, subject: Subject, roleId?: string | null) {
    const entry = (await this.workspace.listWorkingCopies()).find(row => row.workingCopyId === result.workingCopyId);
    if (!entry) throw unavailableTarget();
    const managedLocator = relativePathSchema.parse(path.relative(this.workspace.workspaceRoot, entry.rootPath).split(path.sep).join('/'));
    if (!managedLocator.startsWith('projects/')) throw forbidden();
    if (!await this.store.access({ action: 'registerCopy', managedLocator, name: result.manifest.name,
      workingCopyId: result.workingCopyId, portableProjectId: result.projectId,
      member: subject.globalRole !== 'Admin' && roleId ? { userId: subject.userId, roleId } : undefined })) throw unavailableTarget();
    const target = this.owners.project(subject, await this.owners.index(subject), result.workingCopyId, 'design_get_context');
    return { ...result, manifest: displayManifest(result.manifest, false), designSystemRef: undefined,
      capabilities: this.owners.capabilities(subject, target) };
  }

  async archive(input: Input<'design_archive_project'>, target: ProjectTarget, subject: Subject) {
    const { contentRevision } = await this.workspace.revision(target.workingCopyId);
    if (input.expectedRevision !== contentRevision) throw new DesignError('source_conflict', 'Project source changed.');
    const now = Date.now();
    await this.transition(target, 'archived', now);
    const entry = (await this.store.access({ action: 'listTargets', userId: subject.userId })).find(row => row.workingCopyId === target.workingCopyId);
    if (!entry?.trashId) throw unavailableTarget();
    return { trashId: entry.trashId, projectId: entry.portableProjectId, workingCopyId: entry.workingCopyId,
      projectKey: entry.projectKey, version: entry.version, archivedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + archiveRetention).toISOString() };
  }

  async restore(target: ProjectTarget) {
    if (target.archivedAt === null || target.archivedAt + archiveRetention <= Date.now()) throw unavailableTarget();
    const project = await this.workspace.getProject(target.workingCopyId);
    await this.transition(target, 'active');
    const result = portableProject(project);
    return { ...result, manifest: displayManifest(await this.workspace.readManifest(target.workingCopyId), false), designSystemRef: undefined };
  }

  async purge(target: ProjectTarget, index: AccessIndex) {
    const copies = index.all.filter(copy => copy.projectKey === target.projectKey);
    const parts = target.managedLocator.split('/');
    if (copies.length !== 1 || parts.length !== 2 || parts[0] !== 'projects' || !target.trashId) throw forbidden();
    if (await this.store.gitSync({ action: 'hasPendingSource', projectKey: target.projectKey })) {
      throw new DesignError('git_binding_conflict', 'Queued source must be synchronized before purging the working copy.');
    }
    const source = path.join(this.workspace.workspaceRoot, target.managedLocator);
    const staged = await this.stagedPath(target.trashId);
    if (await entryStat(source)) {
      await validateCanonicalDirectory(source, { requireCanonical: true });
      if (await entryStat(staged)) throw new DesignError('source_conflict', 'Project removal staging already exists.');
      await rename(source, staged);
    }
    await validateCanonicalDirectory(staged, { requireCanonical: true });
    try { await this.transition(target, 'purged'); }
    catch (error) { await rename(staged, source); throw error; }
    const cleanupPending = !await this.cleanup({ ...target, trashId: target.trashId });
    return { trashId: target.trashId, purged: true, ...(cleanupPending ? { cleanupPending } : {}) };
  }

  async recoverPurges() {
    for (const target of await this.store.access({ action: 'listPurgeCleanup' })) await this.cleanup(target);
  }

  private async cleanup(target: PurgedProject): Promise<boolean> {
    try {
      const staged = await this.stagedPath(target.trashId);
      await this.workspace.removeProject(target.workingCopyId);
      if (await entryStat(staged)) {
        await validateCanonicalDirectory(staged, { requireCanonical: true });
        await rm(staged, { recursive: true });
      }
      return this.store.access({ action: 'completePurgeCleanup', projectKey: target.projectKey, trashId: target.trashId });
    } catch { return false; }
  }

  private async stagedPath(trashId: string) {
    const root = path.join(this.workspace.workspaceRoot, 'purging-projects');
    await ensurePrivateDirectory(root);
    return path.join(root, trashId);
  }

  private async transition(target: ProjectTarget, lifecycle: ProjectTarget['lifecycle'], now = Date.now()) {
    if (!await this.store.access({ action: 'setLifecycle', projectKey: target.projectKey, version: target.version, lifecycle, now })) {
      throw new DesignError('source_conflict', 'Project access changed.');
    }
  }
}
