import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import type { OperationName } from '../../src/contracts/operations.js';
import type { ServiceIdentity } from '../../src/contracts/service.types.js';
import type { TrashListEntry } from '../../src/contracts/trash.js';
import { DesignClient } from '../../src/ui/api.js';
import { useContextMenuResolver, type ContextMenuResolver } from '../../src/ui/ContextMenu.js';
import { HomeProjectList } from '../../src/ui/HomeProjectList.js';
import type { WorkingCopy } from '../../src/ui/homeModels.js';
import { TrashPanel } from '../../src/ui/workflow/TrashPanel.js';
import { useWorkflowPages } from '../../src/ui/workflow/useWorkflowPages.js';

const { registerResolver, trashFeed } = vi.hoisted(() => ({ registerResolver: vi.fn(), trashFeed: vi.fn() }));
vi.mock('../../src/ui/ContextMenu.js', { spy: true });
vi.mock('../../src/ui/workflow/useWorkflowPages.js', { spy: true });

vi.mocked(useContextMenuResolver).mockImplementation(registerResolver);
vi.mocked(useWorkflowPages).mockImplementation(trashFeed);
afterEach(() => { vi.unstubAllGlobals(); });

const editOperations: OperationName[] = ['design_mutate_topology', 'design_list_trash', 'design_restore_entity'];
const modeAuth = { external: 'external_session', local: 'trusted_local', server: 'remote_session' } as const;
type Mode = keyof typeof modeAuth;
const noop = () => {};

function makeClient(mode: Mode) {
  const client = new DesignClient('', 'https://design.example.test', 'synthetic');
  client.useIdentity({ actor: 'human', mode, authMode: modeAuth[mode],
    previewOrigin: 'https://preview.design.example.test', operations: editOperations } satisfies ServiceIdentity);
  return client;
}

function makeCopy(role: string, canEdit: boolean, canvasCount: number): WorkingCopy {
  return { projectId: 'project', workingCopyId: 'copy', lastOpenedAt: '',
    canvases: Array.from({ length: canvasCount }, (_, index) => ({ id: `canvas-${index}`, name: `Canvas ${index}`,
      pageCount: 1, artboardCount: 1, pendingApprovalCount: 0 })),
    capabilities: { projectKey: 'project-key', workingCopyId: 'copy', aclVersion: 1, role,
      permissions: canEdit ? ['canvas.edit'] : [], operations: canEdit ? editOperations : [] } };
}

test.each([
  { mode: 'external', role: 'Admin', canEdit: true, canvasCount: 2, visible: true },
  { mode: 'external', role: 'designer', canEdit: true, canvasCount: 2, visible: true },
  { mode: 'external', role: 'client', canEdit: false, canvasCount: 2, visible: false },
  { mode: 'external', role: 'developer', canEdit: false, canvasCount: 2, visible: false },
  { mode: 'external', role: 'designer', canEdit: true, canvasCount: 1, visible: false },
  { mode: 'local', role: 'designer', canEdit: false, canvasCount: 2, visible: true },
  { mode: 'local', role: 'designer', canEdit: false, canvasCount: 1, visible: false },
  { mode: 'server', role: 'Admin', canEdit: true, canvasCount: 2, visible: false },
] as const)('$mode $role with $canvasCount canvases has delete controls: $visible', ({ mode, role, canEdit, canvasCount, visible }) => {
  const copy = makeCopy(role, canEdit, canvasCount);
  const onDeleteCanvas = vi.fn();
  let resolveMenu: ContextMenuResolver | undefined;
  registerResolver.mockImplementation((_priority: number, resolver: ContextMenuResolver) => { resolveMenu = resolver; });
  const markup = renderToStaticMarkup(createElement(HomeProjectList, {
    client: makeClient(mode), copies: [copy], expandedId: copy.workingCopyId, onExpanded: noop, projectNames: {},
    designSystems: [], now: 0, onOpenProject: noop, onOpenCanvas: noop, onOpenDesignSystem: noop,
    onEditProject: noop, onRemoveProject: noop, onChangeProjectDs: noop, onDeleteCanvas,
  }));
  expect(markup).toContain('data-home-canvas-id="canvas-0"');
  expect(markup.includes('aria-label="Удалить холст из проекта?: Canvas 0"')).toBe(visible);

  class CanvasRow extends EventTarget {
    readonly dataset = { workingCopyId: 'copy', homeCanvasId: 'canvas-0' };
    closest(selector: string) { return selector === '[data-home-canvas-id]' ? this : null; }
  }
  vi.stubGlobal('Element', CanvasRow);
  const items = resolveMenu?.(new Event('contextmenu') as MouseEvent, new CanvasRow());
  expect(Array.isArray(items) && items.map(item => item.id)).toEqual(visible
    ? ['home-open-canvas', 'home-canvas-sep', 'home-delete-canvas'] : ['home-open-canvas']);
  const deleteItem = Array.isArray(items) ? items.find(item => item.id === 'home-delete-canvas') : undefined;
  if (deleteItem && 'onSelect' in deleteItem) deleteItem.onSelect();
  expect(onDeleteCanvas.mock.calls).toEqual(visible ? [[copy, copy.canvases?.[0]]] : []);
});

test.each([['Admin', true], ['designer', true], ['client', false], ['developer', false]] as const)(
  'external %s sees the canvas restore action: %s', (role, canEdit) => {
    const copy = makeCopy(role, canEdit, 1);
    if (!copy.capabilities) throw new Error('Expected project capabilities');
    const client = makeClient('external').forProject?.(copy.capabilities);
    if (!client) throw new Error('Expected a project-scoped client');
    const revision = `sha256:${'a'.repeat(64)}`;
    const canvas: TrashListEntry = { trashId: 'trash', entityId: 'canvas-1', entityKind: 'canvas', parentId: null,
      parentIndex: 1, beforeRevision: revision, preservedDescriptorHash: revision, cascadeId: 'cascade',
      deletedEventId: 'deleted', restoredEventId: null, version: 1, displayName: 'Second canvas' };
    trashFeed.mockReturnValue({ items: [canvas], last: { items: [canvas], visibilityVersion: 2 }, busy: false });
    const markup = renderToStaticMarkup(createElement(TrashPanel, { client, workingCopyId: copy.workingCopyId,
      topology: { canvases: [], pages: [], artboards: [] }, projectName: 'Project', changes: 0,
      enqueueMutation: async () => undefined, onRestored: async () => true }));
    expect(markup).toContain('data-trash-entity="canvas-1"');
    expect(markup.includes('Восстановить')).toBe(canEdit);
  },
);
