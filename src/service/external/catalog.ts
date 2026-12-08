import { ZodError } from 'zod';
import { DesignError } from '../../contracts/common.js';
import { recentCanvasLocation } from '../../project/catalog-summary.js';
import { recentItemKey, recentItemSchema, type RecentCanvasIdentity, type RecentItem, type TouchRecentInput } from '../../contracts/recents.js';
import { uiStateSchema, type UiState } from '../../contracts/ui-session.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { getTopology } from '../../project/format.js';
import { permits, unavailableTarget } from './policy.js';
import type { ProjectTarget } from './project-protocol.js';
import type { AccessIndex, ResourceOwners } from './resource-owner.js';
import type { ExternalStore } from './store.js';
import type { Subject } from './subjects.js';

function selectableIds(topology: Awaited<ReturnType<typeof getTopology>>): Set<string> {
  return new Set([...topology.artboards, ...topology.canvases].map(({ value }) => value.id));
}

function missingRegistration(error: unknown): boolean {
  return error instanceof DesignError && ['project_not_registered', 'missing_design_system'].includes(error.code);
}

const unavailableCodes = ['not_found', 'missing_reference', 'forbidden'];

function invalidSystemSource(error: unknown): boolean {
  return error instanceof SyntaxError || error instanceof ZodError ||
    error instanceof DesignError && ['invalid_input', 'unsupported_schema_version', 'resource_limit',
      'forbidden_path', 'path_outside_root', 'symlink_escape'].includes(error.code);
}

export class ExternalCatalog {
  constructor(private readonly workspace: ProjectWorkspace, private readonly store: ExternalStore, private readonly owners: ResourceOwners) {}

  async projects(subject: Subject, index: AccessIndex, visible = index.visible) {
    const states = subject.kind === 'human' ? await this.store.access({ action: 'readUiState', userId: subject.userId, tabKey: subject.tabKey }) : [];
    const camera = new Map(states.map(state => [state.workingCopyId, state.value]));
    const memberCounts = new Map<string, number>();
    if (subject.kind === 'human' && subject.globalRole === 'Admin') {
      for (let offset = 0; offset < visible.length; offset += 100) {
        const projectKeys = visible.slice(offset, offset + 100).map(target => target.projectKey);
        const counts = await this.store.account({ action: 'projectMemberCounts', userId: subject.userId, projectKeys });
        for (const { projectKey, memberCount } of counts) memberCounts.set(projectKey, memberCount);
      }
    }
    const projects = [];
    for (let offset = 0; offset < visible.length; offset += 4) {
      projects.push(...await Promise.all(visible.slice(offset, offset + 4).map(target =>
        this.card(subject, target, camera.get(target.workingCopyId), memberCounts.get(target.projectKey)))));
    }
    return { projects };
  }

  async project(subject: Subject, target: ProjectTarget) {
    const saved = subject.kind === 'human' ? await this.store.access({ action: 'readUiState', userId: subject.userId,
      tabKey: subject.tabKey, workingCopyId: target.workingCopyId }) : [];
    const { workingCopyId, portableProjectId: projectId, visibilityVersion } = target;
    return { workingCopyId, projectId,
      capabilities: this.owners.capabilities(subject, target),
      lastOpenedAt: this.workspace.findWorkingCopy(workingCopyId)?.lastOpenedAt ?? new Date(0).toISOString(),
      uiState: await this.visibleUiState(workingCopyId, visibilityVersion, saved[0]?.value),
    };
  }

  private async card(subject: Subject, target: ProjectTarget, state?: UiState, memberCount?: number) {
    const { workingCopyId, portableProjectId: projectId } = target;
    const capabilities = this.owners.capabilities(subject, target);
    const { manifest, pendingApprovalCount, canvases, updatedAt, selectableIds, pageIds } =
      await this.workspace.summarizeProjectCatalog(workingCopyId, { includeMetadata: true });
    const uiState = target.visibilityVersion !== 1 && state && (state.pageId || state.selectedIds.length) ? {
      ...state, selectedIds: state.selectedIds.filter(id => selectableIds.has(id)),
      pageId: state.pageId === '*' || state.pageId && pageIds.has(state.pageId) ? state.pageId : undefined,
    } : state;
    return { projectId, workingCopyId, name: manifest.name, description: manifest.description,
      updatedAt,
      designSystemRef: manifest.designSystemRef && { systemId: manifest.designSystemRef.systemId },
      componentDirs: capabilities.permissions.includes('canvas.edit') ? manifest.componentDirs : undefined,
      canvases, pendingApprovalCount, capabilities, ...(memberCount === undefined ? {} : { memberCount }),
      lastOpenedAt: this.workspace.findWorkingCopy(workingCopyId)?.lastOpenedAt ?? new Date(0).toISOString(),
      uiState,
    };
  }

  private async visibleUiState(workingCopyId: string, version: number, value?: UiState) {
    if (version === 1 || !value || !value.pageId && !value.selectedIds.length) return value;
    const topology = await getTopology(this.workspace, workingCopyId);
    const selectable = selectableIds(topology);
    return { ...value, selectedIds: value.selectedIds.filter(id => selectable.has(id)),
      pageId: value.pageId === '*' || topology.pages.some(row => row.value.id === value.pageId) ? value.pageId : undefined };
  }

  async systems(subject: Subject, index: AccessIndex) {
    const systems = [];
    const visible = new Set(index.visible.map(target => target.workingCopyId));
    for (const item of await this.workspace.listDesignSystems('external')) {
      const { systemId, name, available, lastOpenedAt } = item;
      const state = await this.store.access({ action: 'readSystem', systemId });
      if (!state || state.archiveId) continue;
      systems.push({ systemId, name, available, lastOpenedAt,
        canArchive: item.available && item.connectedProjects.length === 0 &&
          (subject.globalRole === 'Admin' || state.createdByUserId === subject.userId) &&
          permits(subject, 'design_archive_design_system', undefined, index.permissions),
        connectedProjects: item.connectedProjects.filter(project => visible.has(project.workingCopyId)) });
    }
    return { systems };
  }

  async recents(subject: Subject, index: AccessIndex, limit?: number, workingCopyId?: string) {
    const items = new Map<string, RecentItem>();
    const unavailableSystemIds = new Set<string>();
    const unverifiedSystemIds = new Set<string>();
    const unverifiedCanvases: RecentCanvasIdentity[] = [];
    let firstTransientError: unknown;
    const copies = new Map(index.visible.map(copy => [copy.workingCopyId, copy.portableProjectId]));
    for (let item of await this.store.access({ action: 'readRecents', userId: subject.userId })) {
      if (workingCopyId && (item.kind !== 'canvas' || item.workingCopyId !== workingCopyId)) continue;
      if (item.kind === 'canvas') {
        const projectId = copies.get(item.workingCopyId);
        if (!projectId) continue;
        item = { ...item, projectId };
      }
      const key = recentItemKey(item);
      if (items.has(key)) continue;
      try {
        items.set(key, await this.recent(subject, index, item, item.openedAt, { retryReadFailures: true }));
      } catch (error) {
        // Keep the stored visit and let another copy or project supply a usable card.
        const unavailable = missingRegistration(error) ||
          error instanceof DesignError && unavailableCodes.includes(error.code) ||
          item.kind === 'design_system' && invalidSystemSource(error);
        if (unavailable) {
          if (item.kind === 'design_system') unavailableSystemIds.add(item.systemId);
        } else {
          firstTransientError ??= error;
          if (item.kind === 'design_system') unverifiedSystemIds.add(item.systemId);
          else {
            const { projectId, workingCopyId, canvasId, pageId } = item;
            unverifiedCanvases.push({ projectId, workingCopyId, canvasId, pageId });
          }
        }
        continue;
      }
      if (items.size === limit) break;
    }
    if (!items.size && !unavailableSystemIds.size && firstTransientError !== undefined) throw firstTransientError;
    return {
      items: [...items.values()],
      ...(unavailableSystemIds.size ? { unavailableSystemIds: [...unavailableSystemIds] } : {}),
      ...(unverifiedSystemIds.size ? { unverifiedSystemIds: [...unverifiedSystemIds] } : {}),
      ...(unverifiedCanvases.length ? { unverifiedCanvases } : {}),
    };
  }

  async touchRecent(subject: Subject, index: AccessIndex, input: TouchRecentInput) {
    const item = await this.recent(subject, index, input, new Date().toISOString());
    await this.store.access({ action: 'touchRecent', userId: subject.userId, value: item });
    return { item };
  }

  private async recent(subject: Subject, index: AccessIndex, input: TouchRecentInput, openedAt: string,
    options?: { retryReadFailures: boolean }) {
    const readFailed = (error: unknown): never => {
      if (options?.retryReadFailures && error instanceof DesignError && unavailableCodes.includes(error.code)) {
        // The client clears its cache for unavailable targets, but this lookup passed.
        const retryable = new DesignError('source_conflict', 'Could not read the recent location topology.');
        retryable.cause = error;
        throw retryable;
      }
      throw error;
    };
    if (input.kind === 'design_system') {
      await this.owners.systemTargets(subject, index, input.systemId, 'design_browse_design_system');
      const read = options?.retryReadFailures
        ? this.workspace.resolveBrowsableDesignSystem(input.systemId, 'external')
        : this.workspace.resolveRegisteredDesignSystem(input.systemId, false);
      const { system } = await read;
      return recentItemSchema.parse({ kind: input.kind, systemId: input.systemId, name: system.name, openedAt });
    }
    const target = this.owners.project(subject, index, input.workingCopyId, 'design_touch_recent');
    const summary = await this.workspace.summarizeProjectCatalog(target.workingCopyId).catch(readFailed);
    const canvas = recentCanvasLocation(summary, input.canvasId, input.pageId);
    if (!canvas) throw unavailableTarget();
    return recentItemSchema.parse({ kind: input.kind, openedAt, workingCopyId: target.workingCopyId,
      projectId: target.portableProjectId, projectName: summary.manifest.name, ...canvas,
      designSystemId: summary.manifest.designSystemRef?.systemId });
  }

  async saveState(subject: Subject, index: AccessIndex, workingCopyId: string, raw: UiState) {
    const target = this.owners.project(subject, index, workingCopyId, 'design_save_ui_state');
    const { camera, pageId, selectedIds } = raw;
    if (pageId || selectedIds.length) {
      const topology = await getTopology(this.workspace, workingCopyId);
      const selectable = selectableIds(topology);
      if (pageId && pageId !== '*' && !topology.pages.some(row => row.value.id === pageId) ||
        selectedIds.some(id => !selectable.has(id))) throw unavailableTarget();
    }
    const value = uiStateSchema.parse({ camera, pageId, selectedIds });
    await this.store.access({ action: 'saveUiState', userId: subject.userId, tabKey: subject.tabKey, workingCopyId, value });
    return { workingCopyId, projectId: target.portableProjectId, uiState: value };
  }
}
