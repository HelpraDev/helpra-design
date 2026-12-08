import { localized } from "./localizedCopy.js";
import { recordGitHubStarValueAction } from "./githubStarPrompt.js";
import { useCallback, useState } from "react";
import type { Artboard } from "../contracts/project.js";
import type { PreviewContextMenu } from "../contracts/render.js";
import { errorMessage, type DesignClient } from "./api.js";
import { publicSandbox } from "./publicSandbox.js";
import {
  buildPreviewEditableMenu,
  formatShortcut,
  useContextMenu,
  useContextMenuResolver,
  type ContextMenuItem,
  type ContextMenuState,
} from "./ContextMenu.js";
import { exportResultSchema, jsonSchema, threadSchema, type Camera, type Comments, type OpenProject, type Topology } from "./models.js";
import type { useCanvasPlacement } from "./useCanvasPlacement.js";
import type { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import type { SceneFrame } from "./scene.js";
import type { useArtboardCommands } from "./useArtboardCommands.js";
import { hasProjectPermission } from "./external/useProjectAccess.js";
import { approvalStatusItems, buildArtboardGroupMenu } from "./artboardContextMenuItems.js";
import type { CanvasTaskDraft } from './CanvasTaskComposer.js';
import { poolThreadMenuItem } from "./CommentPoolControls.js";
import type { CameraStore } from "./cameraStore.js";
import type { CommentPool } from "./useCommentPool.js";

interface Options {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  comments: Comments | null;
  commentPool?: CommentPool;
  cameraStore: CameraStore;
  setCamera: React.Dispatch<React.SetStateAction<Camera>>;
  placement: ReturnType<typeof useCanvasPlacement>;
  approvals: ReturnType<typeof useApprovalsPanel>;
  groupCommands: ReturnType<typeof useArtboardCommands>['group'];
  groupFrames: readonly SceneFrame[];
  onSelectArtboard(id: string): boolean;
  onPlayFrame: (id: string, opener?: HTMLElement) => void;
  onFocusArtboard: (id: string) => void;
  onOpenProperties: (id: string) => void;
  onFitAll: () => void;
  onRefreshComments: (change?: unknown) => Promise<boolean>;
  onNotice: (message: string) => void;
  wasRightDrag: () => boolean;
}

export function useWorkbenchContextMenus(options: Options) {
  const {
    client,
    project,
    topology,
    comments,
    commentPool,
    cameraStore,
    setCamera,
    placement,
    approvals,
    groupCommands,
    groupFrames,
    onSelectArtboard,
    onPlayFrame,
    onFocusArtboard,
    onOpenProperties,
    onFitAll,
    onRefreshComments,
    onNotice,
    wasRightDrag,
  } = options;

  const menu = useContextMenu();
  const [groupSend, setGroupSend] = useState<CanvasTaskDraft>();
  const closeGroupSend = useCallback(() => setGroupSend(undefined), []);

  const copyLink = useCallback(
    (params: Record<string, string>, notice: string) => {
      const url = new URL(location.href);
      url.search = new URLSearchParams({ workingCopyId: project.workingCopyId, ...params }).toString();
      void navigator.clipboard?.writeText(url.toString()).catch(() => undefined);
      onNotice(notice);
    },
    [onNotice, project.workingCopyId],
  );

  const exportPng = useCallback(
    async (artboard: Artboard) => {
      if (!client.can("design_export")) return;
      try {
        const result = await client.operation(
          "design_export",
          {
            workingCopyId: project.workingCopyId,
            contentRevision: project.contentRevision,
            format: "png",
            scale: 2,
            scope: { kind: "artboards", ids: [artboard.id] },
          },
          exportResultSchema,
        );
        const file = result.files[0];
        if (file) {
          await client.download(file.resource.url, file.name);
          recordGitHubStarValueAction(client.identity?.mode);
        }
      } catch (reason) {
        onNotice(publicSandbox ? errorMessage(reason) : localized("Не удалось экспортировать PNG"));
      }
    },
    [client, onNotice, project.contentRevision, project.workingCopyId],
  );

  const buildArtboardItems = useCallback(
    (artboard: Artboard, selectedText?: string, opener?: HTMLElement): ContextMenuItem[] => {
      const items: ContextMenuItem[] = [];
      if (selectedText) {
        items.push({
          id: "ab-copy-text",
          label: localized("Копировать текст"),
          icon: "copy",
          shortcut: formatShortcut("Mod+C"),
          onSelect: () => void navigator.clipboard?.writeText(selectedText).catch(() => undefined),
        });
        items.push({ kind: "separator", id: "ab-text-sep" });
      }
      items.push({
        id: "ab-play",
        label: localized("Просмотр макета"),
        icon: "play",
        onSelect: () => onPlayFrame(artboard.id, opener),
      });
      if (placement.canDuplicate) {
        items.push({
          id: "ab-clone-ghost",
          label: localized("Клонировать призраком"),
          icon: "copy",
          onSelect: () => placement.startCloneArtboard(artboard, "full"),
        });
        items.push({
          id: "ab-duplicate-right",
          label: localized("Дублировать рядом"),
          icon: "copy",
          shortcut: formatShortcut("Mod+D"),
          onSelect: () => void placement.duplicateNearby(artboard),
        });
        items.push({
          id: "ab-copy",
          label: localized("Копировать макет"),
          icon: "copy",
          shortcut: formatShortcut("Mod+C"),
          onSelect: () => placement.copyArtboard(artboard),
        });
        items.push({
          id: "ab-clone-empty",
          label: localized("Клонировать пустую рамку"),
          icon: "framePlus",
          onSelect: () => placement.startCloneArtboard(artboard, "empty_shell"),
        });
      }
      if (placement.canSetReference) {
        items.push({ kind: "separator", id: "ab-ref-sep" });
        items.push({
          id: "ab-reference",
          label: localized("Референс проекта"),
          icon: "star",
          checked: Boolean(artboard.reference?.enabled),
          onSelect: () => void placement.toggleReference(artboard),
        });
      }
      const statuses = approvals.canEdit ? approvalStatusItems([artboard], approvals) : [];
      if (statuses.length) {
        items.push({ kind: "separator", id: "ab-status-sep" });
        items.push(...statuses);
      }
      items.push({ kind: "separator", id: "ab-edit-sep" });
      items.push({
        id: "ab-rename",
        label: localized("Переименовать"),
        icon: "pencil",
        onSelect: () => onOpenProperties(artboard.id),
      });
      if (client.can("design_export")) {
        items.push({
          id: "ab-export-png",
          label: localized("Экспорт PNG"),
          icon: "download",
          onSelect: () => void exportPng(artboard),
        });
      }
      if (placement.canMutateTopology) {
        items.push({ kind: "separator", id: "ab-del-sep" });
        items.push({
          id: "ab-delete",
          label: localized("Удалить макет"),
          icon: "trash",
          danger: true,
          onSelect: () => void placement.deleteArtboard(artboard),
        });
      }
      return items;
    },
    [approvals, client, exportPng, onOpenProperties, onPlayFrame, placement],
  );

  function resolveArtboardMenu(board: Artboard, point: { x: number; y: number }, target?: EventTarget | null,
    selectedText?: string): ContextMenuState {
    const member = groupFrames.find(frame => frame.artboard.id === board.id);
    if (!member || groupFrames.length < 2) {
      onSelectArtboard(board.id);
      const opener = target instanceof Element ? target.closest<HTMLElement>("button, [tabindex]") : null;
      return { ...point, label: board.name, items: buildArtboardItems(board, selectedText, opener ?? undefined) };
    }
    return buildArtboardGroupMenu({ workingCopyId: project.workingCopyId, groupFrames, member, topology, point, target, approvals,
      groupCommands, placement, openComposer: setGroupSend, onNotice,
      canSend: !publicSandbox && client.can('design_reply_comment') && hasProjectPermission(client, 'comments.write') });
  }

  const openFromPreview = useCallback(
    (
      artboardId: string,
      point: { x: number; y: number },
      event: PreviewContextMenu,
      onEditAction?: (action: "cut" | "copy" | "paste" | "selectAll", text?: string, menuId?: string) => void,
    ) => {
      if (placement.ghost) {
        placement.cancelGhost();
        menu?.close();
        return;
      }
      const title = document.querySelector<HTMLButtonElement>(
        `article.artboard[data-artboard-id="${CSS.escape(artboardId)}"] .frame-title:not([inert] *)`,
      ) ?? undefined;
      if (event.editableTarget) {
        menu?.open({
          x: point.x,
          y: point.y,
          label: localized("Текст"),
          source: title,
          restoreFocusOnSelect: false,
          input: event.input,
          items: buildPreviewEditableMenu(event, onEditAction),
        });
        return;
      }
      const board = topology.artboards.find(({ value }) => value.id === artboardId)?.value;
      if (!board) return;
      menu?.open({
        ...resolveArtboardMenu(board, point, title, event.selectedText || undefined),
        source: title,
        input: event.input,
      });
    },
    [menu, placement, resolveArtboardMenu, topology.artboards],
  );

  // Priority 100: Cancel Ghost Placement on RMB without opening menu
  useContextMenuResolver(100, () => {
    if (placement.ghost) {
      placement.cancelGhost();
      return "cancel";
    }
    return null;
  });

  // Priority 60: ApprovalsPanel row context menu
  useContextMenuResolver(60, (_event, target) => {
    const row = target instanceof Element
      ? target.closest<HTMLElement>("[data-approval-item]")
      : null;
    if (!row) return null;
    const artboardId = row.dataset.approvalItem;
    if (!artboardId) return null;
    const items: ContextMenuItem[] = [];
    if (approvals.canEdit) {
      items.push(
        {
          id: "apr-approve",
          label: localized("Одобрить"),
          icon: "check",
          onSelect: () => void approvals.setStatus(artboardId, "approved"),
        },
        {
          id: "apr-rework",
          label: localized("На переделку"),
          icon: "undo",
          onSelect: () => void approvals.setStatus(artboardId, "needs_rework"),
        },
        {
          id: "apr-progress",
          label: localized("В работе"),
          onSelect: () => void approvals.setStatus(artboardId, "in_progress"),
        },
        {
          id: "apr-pending",
          label: localized("На одобрение"),
          onSelect: () => void approvals.setStatus(artboardId, "pending_approval"),
        },
        { kind: "separator", id: "apr-sep" },
      );
    }
    items.push(
      {
        id: "apr-goto",
        label: localized("Перейти к макету"),
        icon: "focus",
        onSelect: () => onFocusArtboard(artboardId),
      },
      {
        id: "apr-link",
        label: localized("Скопировать ссылку"),
        icon: "link",
        onSelect: () => copyLink({ artboardId }, localized("Ссылка на макет скопирована")),
      },
    );
    return items;
  });

  // Priority 55: Comment pin or DiscussionsPanel thread row
  useContextMenuResolver(55, (_event, target) => {
    const el = target instanceof Element
      ? target.closest<HTMLElement>(".comment-pin[data-thread-id], .discussion-row[data-thread-id], [data-comment-pool-menu][data-thread-id]")
      : null;
    if (!el) return null;
    const tid = el.dataset.threadId;
    const item = comments?.threads.find(({ thread }) => thread.id === tid);
    if (!item) return null;
    const { thread } = item;
    const items: ContextMenuItem[] = [
      {
        id: "cmt-copy-link",
        label: localized("Скопировать ссылку на тред"),
        icon: "link",
        onSelect: () => copyLink({ artboardId: thread.target.artboardId, threadId: thread.id }, localized("Ссылка на обсуждение скопирована")),
      },
    ];
    const poolItem = poolThreadMenuItem(commentPool, thread);
    if (poolItem) items.push(poolItem);
    if (client.can("design_set_comment_status")) {
      const next = thread.status === "resolved" ? "open" : "resolved";
      items.push({
        id: "cmt-toggle-status",
        label: next === "resolved" ? localized("Закрыть замечание") : localized("Открыть снова"),
        icon: next === "resolved" ? "check" : "refresh",
        onSelect: () => {
          void client
            .operation(
              "design_set_comment_status",
              {
                workingCopyId: project.workingCopyId,
                threadId: thread.id,
                expectedThreadVersion: thread.threadVersion,
                status: next,
              },
              threadSchema,
            )
            .then((updated) => onRefreshComments(updated))
            .catch(() => undefined);
        },
      });
    }
    if (client.can("design_delete_comment")) {
      items.push({ kind: "separator", id: "cmt-del-sep" });
      items.push({
        id: "cmt-delete",
        label: localized("Удалить комментарий"),
        icon: "trash",
        danger: true,
        onSelect: () => {
          void client
            .operation(
              "design_delete_comment",
              {
                workingCopyId: project.workingCopyId,
                threadId: thread.id,
                expectedThreadVersion: thread.threadVersion,
              },
              jsonSchema,
            )
            .then(() => onRefreshComments(thread.id))
            .catch(() => undefined);
        },
      });
    }
    return items;
  });

  // Priority 40: Artboard frame or header on canvas
  useContextMenuResolver(40, (event, target) => {
    const el = target instanceof Element
      ? target.closest<HTMLElement>("article.artboard[data-artboard-id]")
      : null;
    if (!el || wasRightDrag()) return null;
    const board = topology.artboards.find(({ value }) => value.id === el.dataset.artboardId)?.value;
    if (!board) return null;
    return resolveArtboardMenu(board, { x: event.clientX, y: event.clientY }, el);
  });

  // Priority 30: Empty workspace canvas
  useContextMenuResolver(30, (event, target) => {
    const ws = target instanceof Element
      ? target.closest<HTMLElement>(".workspace")
      : null;
    if (!ws || wasRightDrag()) return null;
    const bounds = ws.getBoundingClientRect();
    const camera = cameraStore.get();
    const canvasPoint = {
      x: (event.clientX - bounds.left - camera.x) / camera.zoom,
      y: (event.clientY - bounds.top - camera.y) / camera.zoom,
    };
    const items: ContextMenuItem[] = [];
    if (placement.canCreate) {
      items.push({
        id: "canvas-new-artboard",
        label: localized("Новый макет"),
        icon: "framePlus",
        shortcut: "A",
        onSelect: () => placement.startCreateArtboard(),
      });
    }
    if (placement.canDuplicate) {
      items.push({
        id: "canvas-paste-artboard",
        label: localized("Вставить макет"),
        icon: "copy",
        shortcut: formatShortcut("Mod+V"),
        disabled: !placement.hasClipboard(),
        onSelect: () => void placement.pasteArtboard(canvasPoint),
      });
    }
    items.push({ kind: "separator", id: "canvas-view-sep" });
    items.push(
      {
        id: "canvas-dot-grid",
        label: localized("Сетка точек"),
        icon: "dotGrid",
        checked: placement.showDotGrid,
        onSelect: () => placement.toggleDotGrid(),
      },
      {
        id: "canvas-fit-all",
        label: localized("По экрану"),
        icon: "layers",
        shortcut: formatShortcut("Shift+1"),
        onSelect: onFitAll,
      },
      {
        id: "canvas-zoom-100",
        label: localized("Масштаб 100%"),
        shortcut: formatShortcut("Mod+0"),
        onSelect: () => setCamera((prev) => ({ ...prev, zoom: 1 })),
      },
    );
    return items;
  });

  return { openFromPreview, groupSend, closeGroupSend };
}
