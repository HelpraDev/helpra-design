import { Button as UiButton, Selectable } from "@helpra/ui/primitives";
import { useContext, useRef, useState, type MouseEvent } from "react";
import type { Artboard } from "../contracts/project.js";
import { approvalStatusItems } from "./artboardContextMenuItems.js";
import { ApprovalStatusGlyph } from "./approvals/ApprovalStatusGlyph.js";
import type { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import { CanvasTopologyStatus } from "./CanvasLoading.js";
import { useContextMenu, type ContextMenuItem } from "./ContextMenu.js";
import { InlineNameInput } from "./InlineNameInput.js";
import { localized } from "./localizedCopy.js";
import { IconButton, Button, Dialog, DialogDismissButton, Icon, Notice } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { useWorkflowText } from "./workflow/workflowCopy.js";
import { workflowStatusName } from "./workflow/workflowPresentation.js";

export function CanvasNavArtboards({ title, boards, selectedArtboardId, approvals, onSelectArtboard, onPlayArtboard, onRenameArtboard,
  onDeleteArtboard, deleteBusy }: {
  title: string;
  boards: readonly Artboard[];
  selectedArtboardId: string;
  approvals: ReturnType<typeof useApprovalsPanel>;
  onSelectArtboard(id: string): void;
  onPlayArtboard(id: string, opener?: HTMLElement): void;
  onRenameArtboard?: (board: Artboard, name: string) => Promise<boolean>;
  onDeleteArtboard?: (board: Artboard) => void;
  deleteBusy: boolean;
}) {
  const topologyStatus = useContext(CanvasTopologyStatus);
  const { t } = useWorkbenchLanguage();
  const text = useWorkflowText();
  const contextMenu = useContextMenu();
  const [renameTarget, setRenameTarget] = useState<Artboard>();
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState("");
  const restoreFocusId = useRef<string>(undefined);
  const [deleteId, setDeleteId] = useState<string>();
  const deleteTarget = boards.find(({ id }) => id === deleteId);
  const canOpenActions = Boolean(contextMenu);

  function openMenu(event: MouseEvent<HTMLLIElement | HTMLButtonElement>, board: Artboard, nextArtboardId: string | null) {
    event.preventDefault();
    const trigger = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : undefined;
    const opener = trigger ?? event.currentTarget.querySelector<HTMLElement>(".canvas-nav-artboard-btn") ?? undefined;
    if (trigger && contextMenu?.trigger === trigger) {
      contextMenu.close();
      return;
    }
    const items: ContextMenuItem[] = [{
      id: "nav-artboard-play", label: localized("Просмотр макета"), icon: "play",
      onSelect: () => onPlayArtboard(board.id, opener),
    }];
    if (onRenameArtboard) items.push({
      id: "nav-artboard-rename", label: t("rename"), icon: "pencil", disabled: renameBusy,
      onSelect: () => { setRenameError(""); setRenameTarget(board); },
    });
    const statuses = approvals.canEdit ? approvalStatusItems([board], approvals, nextArtboardId) : [];
    if (statuses.length) {
      if (items.length) items.push({ kind: "separator", id: "nav-artboard-status-separator" });
      items.push(...statuses);
    }
    if (onDeleteArtboard) {
      if (items.length) items.push({ kind: "separator", id: "nav-artboard-delete-separator" });
      items.push({
        id: "nav-artboard-delete", label: t("deleteLabel"), icon: "trash", danger: true, disabled: deleteBusy,
        onSelect: () => setDeleteId(board.id),
      });
    }
    const anchor = trigger?.getBoundingClientRect();
    contextMenu?.open({
      x: anchor?.right ?? event.clientX,
      y: anchor ? anchor.bottom + 4 : event.clientY,
      label: board.name,
      items,
      source: trigger ?? event.currentTarget.querySelector(".canvas-nav-artboard-btn") ?? event.currentTarget,
      ...(trigger && { trigger, align: "end" }),
    });
  }

  async function finishRename(name?: string, restoreFocus = false) {
    if (!renameTarget) return;
    if (restoreFocus) restoreFocusId.current = renameTarget.id;
    setRenameTarget(undefined);
    if (!name || !onRenameArtboard) return;
    setRenameBusy(true);
    try {
      if (!await onRenameArtboard(renameTarget, name)) setRenameError(t("artboardRenameFailed"));
    } catch {
      setRenameError(t("artboardRenameFailed"));
    } finally {
      setRenameBusy(false);
    }
  }

  function restoreRowFocus(button: HTMLButtonElement | null, id: string) {
    if (!button || restoreFocusId.current !== id) return;
    restoreFocusId.current = undefined;
    button.focus({ preventScroll: true });
  }

  return (
    <section className="canvas-nav-section" aria-label={title}>
      <div className="canvas-nav-section-head"><span className="eyebrow">{title}</span></div>
      {boards.length === 0 && topologyStatus === "ready" ? (
        <p className="canvas-nav-empty">{t("noArtboardsOnPage")}</p>
      ) : (
        <ul className="canvas-nav-artboards" aria-busy={topologyStatus === "loading"}>
          {boards.map((board, index) => {
            const item = approvals.displayItems.get(board.id);
            const details = item?.statusDetails?.explicit ? item.statusDetails : undefined;
            const status = (item ? item.approval : board.approval)?.status ?? "draft";
            const statusIcon = (
              <span className={`canvas-nav-status canvas-nav-status--${status}`} aria-hidden="true">
                {status === "approved" && !details ? <Icon name="check" size={12} /> : (
                  <ApprovalStatusGlyph status={status === "draft" ? null : status} color={details?.color} size={13} />
                )}
              </span>
            );
            const selected = board.id === selectedArtboardId;
            const rowClass = `canvas-nav-artboard-btn${selected ? " selected" : ""}`;
            const editing = onRenameArtboard && renameTarget?.id === board.id;
            const menuOpen = contextMenu?.trigger?.dataset.navArtboardActions === board.id;
            const nextArtboardId = boards[index + 1]?.id ?? null;
            return (
              <Selectable as="li" variant="block" ariaMode="none" selected={selected} key={board.id} className={`canvas-nav-artboard-row${selected ? " selected" : ""}`}
                data-local-context-menu={editing ? undefined : ""}
                onContextMenu={editing ? undefined : event => openMenu(event, board, nextArtboardId)}>
                {editing ? (
                  <div className={rowClass}>
                    {statusIcon}
                    <InlineNameInput name={renameTarget.name} label={t("renameArtboardInput")} maxLength={120}
                      onFinish={(name, restoreFocus) => void finishRename(name, restoreFocus)}
                      onEmpty={() => setRenameError(t("artboardNameRequired"))} />
                  </div>
                ) : (
                  <>
                    <UiButton variant="ghost" size="sm" ref={button => restoreRowFocus(button, board.id)} type="button" className={rowClass}
                      aria-current={selected || undefined} aria-description={details ? workflowStatusName(details, text) : undefined}
                      onClick={() => onSelectArtboard(board.id)}>
                      {statusIcon}
                      <span>{board.name}</span>
                    </UiButton>
                    {canOpenActions && (
                      <IconButton size="sm" type="button" className="canvas-nav-more-btn"
                        data-nav-artboard-actions={board.id}
                        aria-label={`${t("artboardActions")} ${board.name}`}
                        aria-haspopup="menu" aria-expanded={menuOpen}
                        onClick={event => openMenu(event, board, nextArtboardId)} icon={<Icon name="more" />} />
                    )}
                  </>
                )}
              </Selectable>
            );
          })}
        </ul>
      )}
      {renameError && <Notice error>{renameError}</Notice>}
      {deleteTarget && onDeleteArtboard && (
        <Dialog title={localized("Удалить макет")} onClose={() => setDeleteId(undefined)}>
          <div className="dialog-body">
            <p><strong>{deleteTarget.name}</strong></p>
            <footer>
              <DialogDismissButton data-dialog-autofocus="">{t("cancel")}</DialogDismissButton>
              <Button variant="danger" disabled={deleteBusy} onClick={() => {
                setDeleteId(undefined);
                onDeleteArtboard(deleteTarget);
              }}>{t("deleteLabel")}</Button>
            </footer>
          </div>
        </Dialog>
      )}
    </section>
  );
}
