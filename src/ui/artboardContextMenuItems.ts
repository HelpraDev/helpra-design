import { createElement } from 'react';
import type { Artboard } from '../contracts/project.js';
import type { ArtboardApprovalStatus } from '../contracts/artboard-approval.js';
import { workflowDefaults } from '../contracts/workflow.js';
import { ApprovalStatusGlyph } from './approvals/ApprovalStatusGlyph.js';
import { frameApproval } from './approvals/approvalUtils.js';
import type { useApprovalsPanel } from './approvals/useApprovalsPanel.js';
import { copyArtboardGroupLinks } from './artboardGroupLinks.js';
import { groupLayout } from './artboardSelectionGeometry.js';
import { screenCount } from './CanvasSelectionOutline.js';
import type { CanvasTaskDraft } from './CanvasTaskComposer.js';
import { formatShortcut, type ContextMenuItem, type ContextMenuState } from './ContextMenu.js';
import { localized } from './localizedCopy.js';
import type { Topology } from './models.js';
import type { SceneFrame } from './scene.js';
import type { useArtboardCommands } from './useArtboardCommands.js';
import type { useCanvasPlacement } from './useCanvasPlacement.js';
import { canAssignCategory } from './workflow/workflowPresentation.js';

type Approvals = ReturnType<typeof useApprovalsPanel>;
type Placement = ReturnType<typeof useCanvasPlacement>;

export function approvalStatusItems(artboards: readonly Artboard[], approvals: Approvals, nextArtboardId?: string | null): ContextMenuItem[] {
  const group = artboards.length > 1;
  const labels = new Map<ArtboardApprovalStatus, string>([
    ["in_progress", localized("В работе")],
    ["pending_approval", localized(group ? "На одобрении" : "На одобрение")],
    ["approved", localized(group ? "Одобрен" : "Одобрено")],
    ["needs_rework", localized(group ? "На доработке" : "На переделку")],
  ]);
  const statuses = approvals.statuses?.filter(status => canAssignCategory(status.category, approvals.canManageQueue));
  const currentStatuses = new Set(artboards.map(board => {
    const item = approvals.displayItems.get(board.id);
    if (!group && item?.statusDetails && !item.statusDetails.explicit) return undefined;
    return item?.statusDetails?.statusId ?? frameApproval(board, item)?.status ?? (group ? 'in_progress' : undefined);
  }));
  const choices = statuses ? statuses.map(status => ({
    id: status.statusId,
    label: status.isDefault && status.name === workflowDefaults[status.category].name
      ? labels.get(status.category) ?? status.name : status.name,
    choice: status,
  })) : Array.from(labels, ([id, label]) => ({ id, label, choice: id }));
  return choices.map(({ id, label, choice }) => {
    const { category, color } = typeof choice === "string" ? { category: choice, color: undefined } : choice;
    const checked = currentStatuses.size === 1 && currentStatuses.has(id);
    return {
      kind: "radio",
      id: `ab-status-${id}`,
      label,
      icon: createElement(ApprovalStatusGlyph, { status: category, color, size: 14 }),
      checked,
      onSelect: () => {
        if (checked) return;
        const first = artboards[0];
        if (group) void approvals.setBatchStatus(artboards.map(board => board.id), choice);
        else if (first) void approvals.setStatus(first.id, choice, undefined, undefined, nextArtboardId);
      },
    };
  });
}

export function buildArtboardGroupMenu({ workingCopyId, groupFrames, member, topology, point, target, approvals, groupCommands,
  placement, canSend, openComposer, onNotice }: {
  workingCopyId: string;
  groupFrames: readonly SceneFrame[];
  member: SceneFrame;
  topology: Topology;
  point: { x: number; y: number };
  target?: EventTarget | null;
  approvals: Approvals;
  groupCommands: ReturnType<typeof useArtboardCommands>['group'];
  placement: Placement;
  canSend: boolean;
  openComposer(draft: CanvasTaskDraft): void;
  onNotice(message: string): void;
}): ContextMenuState {
  const count = groupFrames.length;
  const heading = localized('Выбрано: %1', screenCount(count));
  const items: ContextMenuItem[] = [{ kind: 'separator', id: 'group-title-separator' }];
  if (groupCommands.canClone) items.push({ id: 'group-clone', label: localized('Клонировать (%1)', count), icon: 'clone',
    shortcut: formatShortcut('Mod+D'), disabled: placement.busy, onSelect: () => placement.startCloneGroup(groupFrames) });
  items.push({ id: 'group-copy', label: localized('Копировать (%1)', count), icon: 'copy',
    shortcut: formatShortcut('Mod+C'), onSelect: () => placement.copyGroup(groupFrames) });
  items.push({ id: 'group-copy-links', label: localized('Копировать ссылки (%1)', count), icon: 'link',
    onSelect: () => void copyArtboardGroupLinks(workingCopyId, groupFrames, onNotice) });
  if (canSend) {
    items.push({ id: 'group-send', label: localized('Отправить агенту (%1)…', count), icon: 'sparkle', emphasized: true,
      onSelect: () => {
        const frame = target instanceof Element ? target.closest<HTMLElement>('article.artboard')
          : document.activeElement?.closest<HTMLElement>('article.artboard');
        const paper = frame?.querySelector('.artboard-paper')?.getBoundingClientRect();
        openComposer({ frames: groupFrames, anchor: paper ? { x: paper.left, y: paper.bottom + 54 } : point,
          returnFocus: frame?.closest<HTMLElement>('.workspace') ?? undefined });
      } });
  }
  const layout = groupLayout(groupFrames);
  if (groupCommands.canMove && layout) {
    const pages = topology.pages.map(({ value }) => value).filter(page => page.canvasId === member.page.canvasId
      && groupFrames.some(frame => frame.page.id !== page.id)).toSorted((a, b) => a.order - b.order);
    items.push({ kind: 'submenu', id: 'group-move-page', label: localized('Переместить на страницу'), icon: 'arrowRight',
      disabled: placement.busy || !pages.length, items: pages.map(page => ({ id: page.id, label: page.name, onSelect: () => {
        const first = groupFrames[0];
        if (!first) return;
        const origin = { x: layout.x - (first.position.x - first.artboard.position.x), y: layout.y - (first.position.y - first.artboard.position.y) };
        void groupCommands.moveToPage(layout.members, page.id, origin);
      } })) });
  }
  const statuses = approvals.canEdit ? approvalStatusItems(groupFrames.map(frame => frame.artboard), approvals) : [];
  if (statuses.length) items.push({ kind: 'separator', id: 'group-status-separator' }, ...statuses);
  if (groupCommands.canDelete) items.push({ kind: 'separator', id: 'group-delete-separator' }, {
    id: 'group-delete', label: localized('Удалить (%1)', count), icon: 'trash', danger: true, shortcut: 'Del',
    disabled: placement.busy, onSelect: () => void groupCommands.remove(groupFrames.map(frame => frame.artboard.id)),
  });
  return { ...point, variant: 'artboard-group', label: heading, heading, items };
}
