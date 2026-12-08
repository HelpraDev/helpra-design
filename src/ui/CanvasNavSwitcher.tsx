import { Button as UiButton } from "@helpra/ui/primitives";
import { useId, useRef, useState } from "react";
import type { Canvas } from "../contracts/project.js";
import { useContextMenuResolver } from "./ContextMenu.js";
import { InlineNameInput } from "./InlineNameInput.js";
import { Button, Icon } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

type RenameTarget = { canvas: Canvas; source: "header" | "list"; revision: string };

export function CanvasNavSwitcher({ canvases, activeCanvas, allPagesAvailable, allPages, revision, onCanvas, onAllPages, onRename }: {
  canvases: readonly Canvas[];
  activeCanvas: Canvas | undefined;
  allPagesAvailable: boolean;
  allPages: boolean;
  revision: string;
  onCanvas: (id: string) => void;
  onAllPages: () => void;
  onRename?: (id: string, name: string, expectedRevision: string) => Promise<void>;
}) {
  const { t } = useWorkbenchLanguage();
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const switcher = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<RenameTarget>();
  const [saving, setSaving] = useState(false);
  const focusTarget = useRef<RenameTarget | undefined>(undefined);

  function start(canvas: Canvas, source: RenameTarget["source"]) {
    if (!onRename || saving) return;
    if (source === "list" && !menu.current?.matches(":popover-open")) {
      menu.current?.showPopover({ source: switcher.current ?? undefined });
    }
    setTarget({ canvas, source, revision });
  }

  useContextMenuResolver(55, (_event, element) => {
    if (!onRename || !(element instanceof Element)) return null;
    const row = element.closest<HTMLElement>("[data-nav-canvas-id]");
    const canvas = canvases.find(item => item.id === row?.dataset.navCanvasId);
    if (!canvas) return null;
    return [{
      id: "nav-rename-canvas",
      label: t("renameCanvas"),
      icon: "pencil",
      disabled: saving,
      onSelect: () => start(canvas, row?.closest(".canvas-switch-menu") ? "list" : "header"),
    }];
  });

  function finish(name?: string, restoreFocus = false) {
    if (!target) return;
    if (restoreFocus) focusTarget.current = target;
    setTarget(undefined);
    if (!name || !onRename) return;
    setSaving(true);
    void onRename(target.canvas.id, name, target.revision).finally(() => setSaving(false));
  }

  function restoreFocus(button: HTMLButtonElement | null, canvas: Canvas | undefined, source: RenameTarget["source"]) {
    if (button && focusTarget.current?.source === source && focusTarget.current.canvas.id === canvas?.id) {
      focusTarget.current = undefined;
      button.focus({ preventScroll: true });
    }
  }

  const input = target && <InlineNameInput name={target.canvas.name} label={t("canvasName")} onFinish={finish} />;
  function renameButton(canvas: Canvas, source: RenameTarget["source"]) {
    return onRename && (
      <Button
        variant="ghost"
        icon="pencil"
        className="canvas-rename-trigger"
        aria-label={t("renameCanvas")}
        data-tooltip={t("renameCanvas")}
        aria-disabled={saving || undefined}
        onClick={() => start(canvas, source)}
      />
    );
  }

  return (
    <div className="canvas-nav-choice" data-nav-canvas-id={activeCanvas?.id}>
      {target?.source === "header" ? input : (
        <>
          <UiButton variant="ghost" size="sm"
            ref={button => {
              switcher.current = button;
              restoreFocus(button, activeCanvas, "header");
            }}
            type="button"
            className="canvas-nav-switch"
            aria-label={t("canvases")}
            popoverTarget={menuId}
          >
            <Icon name="layers" size={14} />
            <span className="truncate">{activeCanvas?.name ?? t("canvases")}</span>
            <span className="chooser-chevron"><Icon name="arrow" size={11} /></span>
          </UiButton>
          {activeCanvas && renameButton(activeCanvas, "header")}
        </>
      )}
      <div id={menuId} ref={menu} className="canvas-nav-menu canvas-switch-menu" popover="auto"
        onToggle={event => {
          if (target?.source === "list" && !event.currentTarget.matches(":popover-open")) setTarget(undefined);
        }}
      >
        {canvases.map(canvas => (
          <div key={canvas.id} className="canvas-nav-option" data-nav-canvas-id={canvas.id}>
            {target?.source === "list" && target.canvas.id === canvas.id ? input : (
              <>
                <UiButton variant="ghost" size="sm"
                  ref={button => restoreFocus(button, canvas, "list")}
                  type="button"
                  className="canvas-nav-select"
                  aria-current={canvas.id === activeCanvas?.id ? "true" : undefined}
                  onClick={() => {
                    menu.current?.hidePopover();
                    if (canvas.id !== activeCanvas?.id) onCanvas(canvas.id);
                  }}
                >
                  <Icon name="layers" size={14} />
                  <span className="truncate">{canvas.name}</span>
                </UiButton>
                {renameButton(canvas, "list")}
              </>
            )}
          </div>
        ))}
        {allPagesAvailable && (
          <>
            <hr />
            <UiButton variant="ghost" size="sm"
              type="button"
              aria-current={allPages ? "true" : undefined}
              onClick={() => {
                menu.current?.hidePopover();
                onAllPages();
              }}
            >
              <Icon name="file" size={14} />
              <span>{t("allPages")}</span>
            </UiButton>
          </>
        )}
      </div>
    </div>
  );
}
