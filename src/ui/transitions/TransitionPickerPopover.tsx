import { Input, Button as UiButton } from "@helpra/ui/primitives";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Topology } from "../models.js";
import { Icon } from "../primitives.js";
import { groupTargetArtboards } from "./transitionUtils.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import "./transitions.css";

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 6;

function placePopover(trigger: HTMLElement, popover: HTMLElement) {
  const anchor = trigger.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = popover;
  const { clientWidth, clientHeight } = document.documentElement;
  const bottom = clientHeight - VIEWPORT_MARGIN;
  const below = anchor.bottom + ANCHOR_GAP;
  const above = anchor.top - ANCHOR_GAP - height;
  const y = below + height > bottom && above >= VIEWPORT_MARGIN ? above : below;
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(anchor.right - width, clientWidth - width - VIEWPORT_MARGIN),
  );
  popover.style.left = `${left}px`;
  popover.style.top = `${Math.max(VIEWPORT_MARGIN, Math.min(y, bottom - height))}px`;
}

export function TransitionPickerPopover({
  topology,
  currentArtboardId,
  selectedTargetId,
  trigger,
  busy,
  onChoose,
  onRemove,
  onClose,
}: {
  topology: Topology;
  currentArtboardId: string;
  selectedTargetId?: string | null;
  trigger: HTMLButtonElement;
  busy?: boolean;
  onChoose: (targetArtboardId: string) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const { portal } = useCanvasSurface();
  const { t } = useWorkbenchLanguage();
  const [query, setQuery] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    const panel = panelRef.current;
    if (panel?.isConnected && panel.matches(":popover-open")) panel.hidePopover();
    onClose();
  }, [onClose]);
  const searchRef = useRef<HTMLInputElement>(null);

  const groups = useMemo(
    () => groupTargetArtboards(topology, currentArtboardId, query),
    [topology, currentArtboardId, query],
  );

  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    if (!element.matches(":popover-open")) element.showPopover?.();
    const place = () => placePopover(trigger, element);
    const observer = new ResizeObserver(place);
    observer.observe(element);
    observer.observe(trigger);
    place();
    searchRef.current?.focus({ preventScroll: true });

    function outside(event: Event) {
      const target = event.target;
      if (target instanceof Node && !element?.contains(target) && !trigger.contains(target)) {
        close();
      }
    }

    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
    }

    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("resize", place);
    window.addEventListener("blur", close);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("blur", close);
    };
  }, [trigger, close]);

  return createPortal(
    <div
      ref={panelRef}
      popover="manual"
      className="transition-picker-popover"
      role="dialog"
      aria-label={t("chooseTargetScreen")}
      aria-busy={busy || undefined}
      data-canvas-overlay
      tabIndex={-1}
    >
      <div className="transition-picker-search">
        <Icon name="search" size={14} />
        <Input containerClassName="design-inline-field"
          ref={searchRef}
          type="search"
          aria-label={t("searchScreen")}
          placeholder={t("searchScreen")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="transition-picker-list" role="listbox" aria-label={t("projectScreens")}>
        {groups.length === 0 ? (
          <p className="transition-picker-empty">
            {t(query.trim() ? "noMatchingScreens" : "noOtherScreens")}
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.key} className="transition-picker-group">
              <div className="transition-picker-group-label">{group.label}</div>
              {group.artboards.map((option) => {
                const isSelected = option.artboardId === selectedTargetId;
                return (
                  <UiButton variant="ghost" size="sm"
                    key={option.artboardId}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className="transition-picker-option"
                    data-target-artboard-id={option.artboardId}
                    onClick={() => {
                      onChoose(option.artboardId);
                      close();
                      if (trigger.isConnected) trigger.focus({ preventScroll: true });
                    }}
                  >
                    <span className="truncate">{option.artboardName}</span>
                    <small className="transition-picker-size">
                      {option.width} × {option.height}
                    </small>
                    {isSelected && (
                      <span className="transition-picker-check">
                        <Icon name="check" size={13} />
                      </span>
                    )}
                  </UiButton>
                );
              })}
            </div>
          ))
        )}
      </div>
      {onRemove && (
        <div className="transition-picker-footer">
          <UiButton variant="ghost" size="sm"
            type="button"
            className="transition-picker-remove"
            onClick={() => {
              onRemove();
              close();
              if (trigger.isConnected) trigger.focus({ preventScroll: true });
            }}
          >
            <Icon name="trash" size={13} />
            <span>{t("removeTransition")}</span>
          </UiButton>
        </div>
      )}
    </div>,
    portal ?? document.body,
  );
}
import { useCanvasSurface } from './../external/canvas-surface.js';
