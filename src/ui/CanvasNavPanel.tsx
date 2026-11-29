import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { DesignClient, errorMessage } from "./api.js";
import type { OpenProject, Topology } from "./models.js";
import { InlineNameInput } from "./InlineNameInput.js";
import { CanvasNavSwitcher } from "./CanvasNavSwitcher.js";
import { Button, Icon, Notice } from "./primitives.js";
import { ApprovalStatusGlyph } from "./approvals/ApprovalStatusGlyph.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

const topologyMutationResultSchema = z.object({ contentRevision: z.string() });

interface Props {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  canvasId: string;
  pageId: string;
  selectedArtboardId: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  onCanvas: (id: string) => void;
  onPage: (id: string) => void;
  onSelectArtboard: (id: string) => void;
  onRenameCanvas: (id: string, name: string, expectedRevision: string) => Promise<void>;
  onRefresh: () => Promise<boolean>;
  onNotice?: (message: string) => void;
}

export function CanvasNavPanel({
  client,
  project,
  topology,
  canvasId,
  pageId,
  selectedArtboardId,
  open,
  onToggle,
  onCanvas,
  onPage,
  onSelectArtboard,
  onRenameCanvas,
  onRefresh,
  onNotice,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const [menuPageId, setMenuPageId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pendingSelectNewPageRef = useRef<Set<string> | null>(null);
  const pageMenuTriggerRef = useRef<HTMLButtonElement>(null);

  const canvases = topology.canvases.toSorted((a, b) => a.value.order - b.value.order);
  const activeCanvas = canvases.find(({ value }) => value.id === canvasId)?.value ?? canvases[0]?.value;
  const pages = topology.pages
    .map(({ value }) => value)
    .filter((item) => item.canvasId === (activeCanvas?.id ?? canvasId))
    .toSorted((a, b) => a.order - b.order);
  const activePage = pages.find((item) => item.id === pageId);
  const artboardsTitle = t(pageId ? "artboardsTitle" : "allBoards");
  const pageArtboards = topology.artboards
    .map(({ value }) => value)
    .filter((board) => (pageId ? board.pageId === pageId : pages.some((p) => p.id === board.pageId)))
    .toSorted((a, b) => a.name.localeCompare(b.name, "ru"));
  const canMutate = client.can("design_mutate_topology");

  useEffect(() => {
    const previousIds = pendingSelectNewPageRef.current;
    if (!previousIds) return;
    const created = pages.find((item) => !previousIds.has(item.id));
    if (created) {
      pendingSelectNewPageRef.current = null;
      onPage(created.id);
    }
  }, [pages, onPage]);

  useEffect(() => {
    if (!open) {
      setMenuPageId(null);
      setRenamingId(null);
    }
  }, [open]);

  useEffect(() => {
    if (!menuPageId) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(".page-menu-anchor")) {
        setMenuPageId(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setMenuPageId(null);
        pageMenuTriggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuPageId]);

  async function mutate(
    payload: Record<string, unknown>,
    after?: () => void,
  ) {
    if (busy || !canMutate) return;
    setBusy(true);
    setError("");
    try {
      await client.operation(
        "design_mutate_topology",
        {
          workingCopyId: project.workingCopyId,
          operationId: `nav-${crypto.randomUUID()}`,
          expectedRevision: project.contentRevision,
          ...payload,
        },
        topologyMutationResultSchema,
      );
      await onRefresh();
      after?.();
    } catch (reason) {
      pendingSelectNewPageRef.current = null;
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  function handleAddPage() {
    if (!activeCanvas) return;
    const nextIndex = pages.length + 1;
    const name = `${t("defaultPageName")} ${nextIndex}`;
    pendingSelectNewPageRef.current = new Set(pages.map((p) => p.id));
    void mutate({
      kind: "create",
      entity: "page",
      parentId: activeCanvas.id,
      value: { name },
    });
  }

  function commitRename(targetId: string, name?: string) {
    setRenamingId(null);
    if (!name) return;
    void mutate({
      kind: "rename",
      entity: "page",
      id: targetId,
      value: { name },
    });
  }

  function handleReorder(targetId: string, delta: -1 | 1) {
    if (!activeCanvas) return;
    const idx = pages.findIndex((p) => p.id === targetId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= pages.length) return;
    setMenuPageId(null);
    void mutate({
      kind: "move",
      entity: "page",
      id: targetId,
      value: { order: nextIdx },
    });
  }

  function handleDeletePage(targetId: string) {
    if (pages.length <= 1) return;
    setMenuPageId(null);
    const fallback = pages.find((p) => p.id !== targetId)?.id ?? "";
    void mutate(
      { kind: "delete", entity: "page", id: targetId },
      () => {
        if (pageId === targetId && fallback) onPage(fallback);
      },
    );
  }

  function handleCopyPageLink(targetId: string) {
    setMenuPageId(null);
    const url = new URL(location.href);
    url.searchParams.set("workingCopyId", project.workingCopyId);
    if (activeCanvas) url.searchParams.set("canvasId", activeCanvas.id);
    url.searchParams.set("pageId", targetId);
    const firstBoard = topology.artboards.find(({ value }) => value.pageId === targetId)?.value;
    if (firstBoard) url.searchParams.set("artboardId", firstBoard.id);
    else url.searchParams.delete("artboardId");
    void navigator.clipboard?.writeText(url.toString()).catch(() => undefined);
    onNotice?.(t("pageLinkCopied"));
  }

  return (
    <>
      <div className="canvas-breadcrumb" data-testid="canvas-breadcrumb">
        <button
          type="button"
          className={`canvas-breadcrumb-trigger ${open ? "open" : ""}`}
          aria-label={t("canvasAndPage")}
          aria-expanded={open}
          onClick={() => onToggle(!open)}
        >
          <span className="breadcrumb-project truncate">{project.manifest.name}</span>
          {activeCanvas && (
            <>
              <span className="breadcrumb-sep" aria-hidden="true">›</span>
              <span className="breadcrumb-canvas truncate">{activeCanvas.name}</span>
            </>
          )}
          <span className="breadcrumb-sep" aria-hidden="true">›</span>
          <strong className="breadcrumb-page truncate">
            {activePage?.name ?? (pageId === "" ? t("allPages") : t("pagesTitle"))}
          </strong>
          <span className="chooser-chevron">
            <Icon name="arrow" size={10} />
          </span>
        </button>
      </div>

      {open && (
        <aside
          className="canvas-nav-panel"
          aria-label={t("projectNavigation")}
          data-testid="canvas-nav-panel"
        >
          <div className="canvas-nav-head">
            <CanvasNavSwitcher
              canvases={canvases.map(({ value }) => value)}
              activeCanvas={activeCanvas}
              allPagesAvailable={pages.length > 1}
              allPages={pageId === ""}
              revision={project.contentRevision}
              onCanvas={onCanvas}
              onAllPages={() => onPage("")}
              onRename={client.can("design_rename_canvas") ? onRenameCanvas : undefined}
            />
            <Button
              variant="ghost"
              icon="close"
              aria-label={t("hideNavigation")}
              onClick={() => onToggle(false)}
            />
          </div>

          <div className="canvas-nav-scroll">
            <section className="canvas-nav-section" aria-label={t("pagesTitle")}>
              <div className="canvas-nav-section-head">
                <span className="eyebrow">{t("pagesTitle")}</span>
              </div>
              <ul className="canvas-nav-pages">
                {pages.map((page, index) => {
                  const isCurrent = page.id === pageId;
                  const isRenaming = renamingId === page.id;
                  const menuOpen = menuPageId === page.id;
                  const isLastPage = pages.length <= 1;
                  return (
                    <li
                      key={page.id}
                      className={`canvas-nav-page-row ${isCurrent ? "selected" : ""} ${menuOpen ? "menu-open" : ""}`}
                      data-page-id={page.id}
                    >
                      {isRenaming ? (
                        <InlineNameInput
                          className="canvas-nav-rename-input"
                          label={t("renamePageInput")}
                          name={page.name}
                          onFinish={name => commitRename(page.id, name)}
                        />
                      ) : (
                        <button
                          type="button"
                          className="canvas-nav-page-btn"
                          aria-current={isCurrent ? "page" : undefined}
                          onClick={() => onPage(page.id)}
                        >
                          <Icon name="file" size={14} />
                          <span>{page.name}</span>
                        </button>
                      )}
                      {!isRenaming && (
                        <div className="page-menu-anchor">
                          <button
                            type="button"
                            className="canvas-nav-more-btn"
                            aria-label={`${t("pageActions")} ${page.name}`}
                            aria-expanded={menuOpen}
                            onClick={(event) => {
                              event.stopPropagation();
                              pageMenuTriggerRef.current = event.currentTarget;
                              setMenuPageId(menuOpen ? null : page.id);
                            }}
                          >
                            <Icon name="more" size={14} />
                          </button>
                          {menuOpen && (
                            <div
                              className="canvas-nav-menu page-actions-menu"
                              role="menu"
                              popover="manual"
                              ref={(menu) => {
                                const source = pageMenuTriggerRef.current;
                                if (menu && source) menu.showPopover({ source });
                              }}
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => handleCopyPageLink(page.id)}
                              >
                                <Icon name="link" size={13} />
                                <span>{t("copyLink")}</span>
                              </button>
                              {canMutate && (
                                <>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setMenuPageId(null);
                                      setRenamingId(page.id);
                                    }}
                                  >
                                    <Icon name="pencil" size={13} />
                                    <span>{t("rename")}</span>
                                  </button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={busy || index === 0}
                                    onClick={() => handleReorder(page.id, -1)}
                                  >
                                    <Icon name="arrowLeft" size={13} />
                                    <span>{t("moveUp")}</span>
                                  </button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={busy || index === pages.length - 1}
                                    onClick={() => handleReorder(page.id, 1)}
                                  >
                                    <Icon name="arrowRight" size={13} />
                                    <span>{t("moveDown")}</span>
                                  </button>
                                  <hr />
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className="danger"
                                    disabled={busy || isLastPage}
                                    data-tooltip={isLastPage ? t("cannotDeleteLastPage") : undefined}
                                    onClick={() => handleDeletePage(page.id)}
                                  >
                                    <Icon name="trash" size={13} />
                                    <span>{t("deleteLabel")}</span>
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {canMutate && activeCanvas && (
                <button
                  type="button"
                  className="canvas-nav-add-page"
                  disabled={busy}
                  onClick={handleAddPage}
                >
                  <Icon name="plus" size={13} />
                  <span>{t("newPage")}</span>
                </button>
              )}
              {error && <Notice error>{error}</Notice>}
            </section>

            <section className="canvas-nav-section" aria-label={artboardsTitle}>
              <div className="canvas-nav-section-head">
                <span className="eyebrow">{artboardsTitle}</span>
              </div>
              {pageArtboards.length === 0 ? (
                <p className="canvas-nav-empty">{t("noArtboardsOnPage")}</p>
              ) : (
                <ul className="canvas-nav-artboards">
                  {pageArtboards.map((board) => {
                    const status = board.approval?.status ?? "draft";
                    return (
                      <li key={board.id}>
                        <button
                          type="button"
                          className={`canvas-nav-artboard-btn ${board.id === selectedArtboardId ? "selected" : ""}`}
                          onClick={() => onSelectArtboard(board.id)}
                        >
                          <span className={`canvas-nav-status canvas-nav-status--${status}`} aria-hidden="true">
                            {status === "approved" ? <Icon name="check" size={12} /> : (
                              <ApprovalStatusGlyph status={status === "draft" ? null : status} size={13} />
                            )}
                          </span>
                          <span>{board.name}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        </aside>
      )}
    </>
  );
}
