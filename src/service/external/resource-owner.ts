import { availableSystemIds } from '../git-system-availability.js';
import path from 'node:path';
import type { ProjectCapabilities, ProjectPermission } from '../../contracts/external-access.js';
import { operationSchemas, type OperationName } from '../../contracts/operations.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { authorize, forbidden, permits, projectPermissions, ruleFor, unavailableTarget } from './policy.js';
import type { ProjectTarget, TargetSelector } from './project-protocol.js';
import type { ExternalStore } from './store.js';
import type { Subject } from './subjects.js';
import { requireResolvedSystemPublication } from './integrations/system-publication.js';

export const operationNames: OperationName[] = Object.keys(operationSchemas).filter(isOperationName);
export function isOperationName(name: string): name is OperationName {
  return Object.hasOwn(operationSchemas, name);
}
type SystemLifecycleAction = 'design_archive_design_system' | 'design_purge_design_system';
export function isSystemLifecycle(action: OperationName): action is SystemLifecycleAction {
  return action === 'design_archive_design_system' || action === 'design_purge_design_system';
}

export type AccessIndex = Awaited<ReturnType<ResourceOwners['index']>>;
export class ResourceOwners {
  constructor(private readonly store: ExternalStore, private readonly workspace: ProjectWorkspace) {}

  async index(subject: Subject) {
    const [rows, registry] = await Promise.all([
      this.store.access({ action: 'listTargets', userId: subject.userId }),
      this.workspace.listWorkingCopies(),
    ]);
    const entries = new Map(registry.map(entry => [entry.workingCopyId, entry]));
    const targets = rows.filter(row => {
      const entry = entries.get(row.workingCopyId);
      return entry?.projectId === row.portableProjectId && entry.rootPath === this.locatorPath(row.managedLocator);
    });
    const visible = targets.filter(row => row.lifecycle === 'active' && (subject.globalRole === 'Admin' || row.roleId !== null));
    const permissions = [...new Set<ProjectPermission>([
      ...(subject.defaultRole?.permissions ?? []), ...visible.flatMap(target => projectPermissions(subject, target)),
    ])];
    return { all: targets, visible, entries, permissions };
  }

  private locatorPath(locator: string) {
    return path.join(this.workspace.workspaceRoot, locator);
  }

  async target(subject: Subject, selector: TargetSelector, lifecycle: 'active' | 'archived' = 'active'): Promise<ProjectTarget> {
    const target = await this.store.access({ action: 'readTarget', userId: subject.userId, target: selector });
    if (!target || target.lifecycle !== lifecycle || subject.globalRole !== 'Admin' && !target.roleId) throw unavailableTarget();
    const entry = this.workspace.findWorkingCopy(target.workingCopyId);
    if (entry?.projectId !== target.portableProjectId || entry.rootPath !== this.locatorPath(target.managedLocator)) throw unavailableTarget();
    return target;
  }

  projectManifest(workingCopyId: string) {
    return this.workspace.readManifest(workingCopyId);
  }

  async systemStatusWatermark() {
    const [lifecycle, availableSystems] = await Promise.all([
      this.store.access({ action: 'listSystemLifecycle' }),
      this.availableSystems(),
    ]);
    return { lifecycle, availableSystems };
  }

  systemAvailable(systemId: string): Promise<boolean> {
    return this.workspace.designSystemAvailable(systemId, 'external');
  }

  availableSystems(): Promise<Set<string>> {
    return availableSystemIds(this.workspace, 'external');
  }

  async systemTargets(subject: Subject, index: AccessIndex | undefined, systemId: string, action: OperationName): Promise<ProjectTarget[]> {
    if (isSystemLifecycle(action)) {
      const state = await this.authorizeSystemLifecycle(subject, systemId, action, index);
      await requireResolvedSystemPublication(this.store, systemId);
      if (Boolean(state.archiveId) !== (action === 'design_purge_design_system')) throw unavailableTarget();
      return [];
    }
    authorize(subject, action, undefined, index?.permissions);
    const state = await this.store.access({ action: 'readSystem', systemId });
    if (!state || state.archiveId) throw unavailableTarget();
    if (!ruleFor(action).write || subject.globalRole === 'Admin') return [];
    const connected = (await Promise.all((index ?? await this.index(subject)).all.map(async row =>
      (await this.workspace.readManifest(row.workingCopyId)).designSystemRef?.systemId === systemId ? row : undefined)))
      .filter(row => row !== undefined);
    if (connected.some(row => row.lifecycle !== 'active' || !permits(subject, action, row))) throw forbidden();
    return connected;
  }

  async authorizeSystemEdit(subject: Subject, systemId: string) {
    const index = subject.globalRole === 'Admin' ? undefined : await this.index(subject);
    const state = await this.store.access({ action: 'readSystem', systemId });
    if (!state || state.archiveId) throw unavailableTarget();
    if (state.createdByUserId === subject.userId || subject.globalRole === 'Admin') {
      authorize(subject, 'design_apply_design_system_files', undefined, index?.permissions);
      return;
    }
    const connected = await this.systemTargets(subject, index, systemId, 'design_apply_design_system_files');
    if (!connected.length) throw forbidden();
  }

  async authorizeSystemLifecycle(subject: Subject, systemId: string, action: SystemLifecycleAction, index?: AccessIndex) {
    const permissions = subject.globalRole === 'Admin' ? undefined : (index ?? await this.index(subject)).permissions;
    authorize(subject, action, undefined, permissions);
    const state = await this.store.access({ action: 'readSystem', systemId });
    if (!state) throw unavailableTarget();
    if (subject.globalRole !== 'Admin' && state.createdByUserId !== subject.userId) throw forbidden();
    return state;
  }

  project(subject: Subject, index: AccessIndex, workingCopyId: string, action: OperationName): ProjectTarget {
    const target = index.visible.find(row => row.workingCopyId === workingCopyId);
    if (!target) throw unavailableTarget();
    authorize(subject, action, target);
    return target;
  }

  capabilities(subject: Subject, target: ProjectTarget): ProjectCapabilities {
    const role = subject.globalRole === 'Admin' ? 'Admin' : target.roleId;
    if (!role) throw unavailableTarget();
    return { projectKey: target.projectKey, workingCopyId: target.workingCopyId, aclVersion: target.aclVersion, role,
      permissions: projectPermissions(subject, target), operations: operationNames.filter(name => permits(subject, name, target)) };
  }

  listOperations(subject: Subject, index: Pick<AccessIndex, 'visible' | 'all' | 'permissions'>): OperationName[] {
    return operationNames.filter(name => {
      const target = ruleFor(name).target;
      if (target === 'trash') return (subject.globalRole === 'Admin' && permits(subject, name)) ||
        index.all.some(row => permits(subject, name, row));
      return target === 'instance' || target === 'system' || target === 'recent' || name === 'design_list_assets'
        ? permits(subject, name, undefined, index.permissions)
        : index.visible.some(row => permits(subject, name, row));
    });
  }
}
