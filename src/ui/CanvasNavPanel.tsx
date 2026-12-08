import { browserUuid } from '../shared/browser-uuid.js';
import { useCanvasNavClearance } from "./useCanvasNavClearance.js";
import { Button as UiButton, Selectable } from "@helpra/ui/primitives";
import { formatShortcut, useContextMenu, useContextMenuResolver, type ContextMenuItem } from "./ContextMenu.js";
import { CanvasPanel } from './CanvasPanel.js';
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { z } from "zod";
import { DesignClient, errorMessage } from "./api.js";
import type { OpenProject, Topology } from "./models.js";
import { InlineNameInput } from "./InlineNameInput.js";
import { useScrollFade } from "./useScrollFade.js";
import { sandboxAdminPageId } from "../sandbox/admin/screens.js";
import { publicSandbox } from "./publicSandbox.js";
import { CanvasBreadcrumb } from "./CanvasBreadcrumb.js";
import { CanvasNavArtboards } from "./CanvasNavArtboards.js";
import { CanvasNavSwitcher } from "./CanvasNavSwitcher.js";
import { IconButton, Button, Icon, Notice } from "./primitives.js";
import { Toast } from "./Toaster.js";
import { localized } from "./localizedCopy.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

const topologyMutationResultSchema = z.object({ contentRevision: z.string() });
const pageMutationTimeoutMs = 20_000;

interface Props extends Pick<ComponentProps<typeof CanvasNavArtboards>,
  "approvals" | "selectedArtboardId" | "onSelectArtboard" | "onPlayArtboard" | "onRenameArtboard" | "onDeleteArtboard" | "deleteBusy"> {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  canvasId: string;
  pageId: string;
  open: boolean;
  hidden?: boolean;
  onToggle: (open: boolean) => void;
  onCanvas: (id: string) => void;
  onPage: (id: string) => void;
  onRenameCanvas: (id: string, name: string, expectedRevision: string) => Promise<void>;
  onRefresh: () => Promise<boolean>;
  canPasteArtboard?: () => boolean;
  onPasteArtboard?: (pageId: string) => void;
  onNotice?: (message: string) => void;
}

export function CanvasNavPanel({
  client,
  project,
  topology,
  approvals,
  canvasId,
  pageId,
  selectedArtboardId,
  open,
  hidden,
  onToggle,
  onCanvas,
  onPage,
  onSelectArtboard,
  onPlayArtboard,
  onRenameArtboard,
  onDeleteArtboard,
  deleteBusy,
  onRenameCanvas,
  onRefresh,
  onNotice,
  canPasteArtboard,
  onPasteArtboard,
}: Props) {
  const { t } = useWorkbenchLanguage();
  const contextMenu = useContextMenu();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pendingSelectNewPageRef = useRef<Set<string> | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useScrollFade(scrollRef, { bothEdges: true, enabled: open });

  const canvases = topology.canvases.toSorted((a, b) => a.value.order - b.value.order);
  const activeCanvas = canvases.find(({ value }) => value.id === canvasId)?.value ?? canvases[0]?.value;
  const pages = topology.pages
    .map(({ value }) => value)
    .filter((item) => item.canvasId === (activeCanvas?.id ?? canvasId))
    .toSorted((a, b) => a.order - b.order);
  const activePage = pages.find((item) => item.id === pageId);
  const pageLabel = (page: typeof pages[number]) => publicSandbox && page.id === sandboxAdminPageId ? t("sandboxAdminPage") : page.name;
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
    if (!open) setRenamingId(null);
  }, [open]);
  const anchor = useCanvasNavClearance(open);

  async function mutate(
    payload: Record<string, unknown>,
    after?: () => void,
  ) {
    if (busy || !canMutate) return;
    setBusy(true);
    setError("");
    const deadline = AbortSignal.timeout(pageMutationTimeoutMs);
    try {
      await client.operation(
        "design_mutate_topology",
        {
          workingCopyId: project.workingCopyId,
          operationId: `nav-${browserUuid()}`,
          expectedRevision: project.contentRevision,
          ...payload,
        },
        topologyMutationResultSchema,
        deadline,
      );
      if (!await onRefresh().catch(() => false)) {
        setError(t("pageMutationRefreshFailed"));
        return;
      }
      after?.();
    } catch (reason) {
      pendingSelectNewPageRef.current = null;
      setError(deadline.aborted ? t("pageMutationTimeout") : errorMessage(reason));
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
    void mutate({
      kind: "move",
      entity: "page",
      id: targetId,
      value: { order: nextIdx },
    });
  }

  function handleDeletePage(targetId: string) {
    if (pages.length <= 1) return;
    const fallback = pages.find((p) => p.id !== targetId)?.id ?? "";
    void mutate(
      { kind: "delete", entity: "page", id: targetId },
      () => {
        if (pageId === targetId && fallback) onPage(fallback);
      },
    );
  }

  function handleCopyPageLink(targetId: string) {
    const url = new URL(location.href);
    url.search = "";
    url.hash = "";
    url.searchParams.set("workingCopyId", project.workingCopyId);
    if (activeCanvas) url.searchParams.set("canvasId", activeCanvas.id);
    url.searchParams.set("pageId", targetId);
    const firstBoard = topology.artboards.find(({ value }) => value.pageId === targetId)?.value;
    if (firstBoard) url.searchParams.set("artboardId", firstBoard.id);
    void navigator.clipboard?.writeText(url.toString()).catch(() => undefined);
    onNotice?.(t("pageLinkCopied"));
  }

  function pageMenuItems(id: string): ContextMenuItem[] {
    const index = pages.findIndex(page => page.id === id);
    const items: ContextMenuItem[] = [{
      id: "nav-page-link", label: t("copyLink"), icon: "link", onSelect: () => handleCopyPageLink(id),
    }];
    if (canPasteArtboard?.() && onPasteArtboard) items.push({
      id: "nav-page-paste", label: localized("Вставить макет на страницу"), icon: "copy",
      shortcut: formatShortcut("Mod+V"), onSelect: () => onPasteArtboard(id),
    });
    if (canMutate) items.push(
      { id: "nav-page-rename", label: t("rename"), icon: "pencil", disabled: busy, onSelect: () => setRenamingId(id) },
      { id: "nav-page-up", label: t("moveUp"), icon: "arrowLeft", disabled: busy || index === 0, onSelect: () => handleReorder(id, -1) },
      { id: "nav-page-down", label: t("moveDown"), icon: "arrowRight", disabled: busy || index === pages.length - 1, onSelect: () => handleReorder(id, 1) },
      { id: "nav-page-divider", kind: "separator" },
      { id: "nav-page-delete", label: t("deleteLabel"), icon: "trash", danger: true, disabled: busy || pages.length <= 1,
        description: pages.length <= 1 ? t("cannotDeleteLastPage") : undefined, onSelect: () => handleDeletePage(id) },
    );
    return items;
  }

  useContextMenuResolver(50, (event, target) => {
    if (!open || !(target instanceof Element)) return null;
    const id = target.closest<HTMLElement>(".canvas-nav-page-row")?.dataset.pageId;
    const page = pages.find(item => item.id === id);
    return page ? {
      x: event.clientX, y: event.clientY, label: page.name, items: pageMenuItems(page.id), variant: "page-actions",
    } : null;
  });

  return (
    <>
      <Toast elevation="lift" open={Boolean(error)} tone="error" className="page-mutation-error">
        <span className="toast-message">{error}</span>
        <div className="toast-actions">
          <Button variant="ghost" onClick={() => {
            setError("");
            void onRefresh();
          }}>{localized("Обновить проект")}</Button>
          <Button variant="ghost" icon="close" aria-label={t("close")} onClick={() => setError("")} />
        </div>
      </Toast>
      <div className="canvas-nav-anchor" ref={anchor}>
          <CanvasBreadcrumb
            projectName={project.manifest.name}
            canvasName={activeCanvas?.name}
            pageName={activePage ? pageLabel(activePage) : pageId === "" ? t("allPages") : t("pagesTitle")}
            annotationsOmitted={project.diagnostics.some(warning => warning.code === "topology_annotations_omitted" &&
              (activePage ? warning.targetId === activePage.id : pages.some(page => page.id === warning.targetId)))}
            open={open}
            hidden={hidden}
            onToggle={onToggle}
          />

          <CanvasPanel open={open} focusTarget=".canvas-breadcrumb-trigger">
            <aside
              className="canvas-nav-panel"
              aria-label={t("projectNavigation")}
              data-testid="canvas-nav-panel"
            >
              <div className="canvas-nav-head scroll-fade-head">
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

              <div className="canvas-nav-scroll scroll-fade helpra-scroll-edges" ref={scrollRef}>
                <section className="canvas-nav-section" aria-label={t("pagesTitle")}>
                  <div className="canvas-nav-section-head">
                    <span className="eyebrow">{t("pagesTitle")}</span>
                  </div>
                  <ul className="canvas-nav-pages">
                    {pages.map((page) => {
                      const isCurrent = page.id === pageId;
                      const isRenaming = renamingId === page.id;
                      return (
                        <Selectable as="li" variant="block" ariaMode="none" selected={isCurrent}
                          key={page.id}
                          className={`canvas-nav-page-row${isCurrent ? " selected" : ""}`}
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
                            <UiButton variant="ghost" size="sm"
                              type="button"
                              className="canvas-nav-page-btn"
                              aria-current={isCurrent ? "page" : undefined}
                              onClick={() => onPage(page.id)}
                            >
                              <Icon name="file" size={14} />
                              <span>{pageLabel(page)}</span>
                            </UiButton>
                          )}
                          {!isRenaming && (
                            <IconButton size="sm"
                              className="canvas-nav-more-btn"
                              aria-label={`${t("pageActions")} ${page.name}`}
                              aria-haspopup="menu"
                              aria-expanded={contextMenu?.trigger?.dataset.navPageMenu === page.id}
                              data-nav-page-menu={page.id}
                              onClick={(event) => {
                                const trigger = event.currentTarget;
                                if (contextMenu?.trigger === trigger) { contextMenu.close(); return; }
                                const anchor = trigger.getBoundingClientRect();
                                contextMenu?.open({ x: anchor.right, y: anchor.bottom + 4, trigger, align: "end",
                                  label: page.name, items: pageMenuItems(page.id), variant: "page-actions" });
                              }}
                              icon={<Icon name="more" />}
                            />
                          )}
                        </Selectable>
                      );
                    })}
                  </ul>
                  {canMutate && activeCanvas && (
                    <UiButton variant="ghost" size="sm"
                      type="button"
                      className="canvas-nav-add-page"
                      disabled={busy}
                      onClick={handleAddPage}
                    >
                      <Icon name="plus" size={13} />
                      <span>{t("newPage")}</span>
                    </UiButton>
                  )}
                </section>

                <CanvasNavArtboards
                  key={JSON.stringify([project.workingCopyId, canvasId, pageId])}
                  title={artboardsTitle}
                  boards={pageArtboards}
                  approvals={approvals}
                  selectedArtboardId={selectedArtboardId}
                  onSelectArtboard={onSelectArtboard}
                  onPlayArtboard={onPlayArtboard}
                  onRenameArtboard={onRenameArtboard}
                  onDeleteArtboard={onDeleteArtboard}
                  deleteBusy={deleteBusy}
                />
              </div>
              {approvals.error && <div className="canvas-nav-approval-error"><Notice error>{approvals.error}</Notice></div>}
            </aside>
          </CanvasPanel>
      </div>
    </>
  );
}
