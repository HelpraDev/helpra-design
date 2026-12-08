import { Button, useOverlayDismissal } from "@helpra/ui/primitives";
import { useCanvasSurface } from './external/canvas-surface.js';
import { canvasGestureSurface } from "./canvasGesture.js";
import { localized } from "./localizedCopy.js";
import type { BrowserHost } from "./browserHost.js";
import { openNativeContextMenu } from "./contextMenuNative.js";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./primitives.js";
import {
  buildPreviewEditableMenu,
  buildTextInputMenu,
  invalidatePendingMenuActions,
  isEditableElement,
  restoreFocusAfterPointerDismiss,
  returnMenuFocus,
} from "./contextMenuEditable.js";
import { observeOverlayPlacement, observeOverlayTheme, overlayPortal } from "./useAnchoredOverlay.js";
import "./context-menu.css";

export { buildPreviewEditableMenu };

type ContextMenuAction = {
  id: string;
  label: string;
  icon?: IconName | ReactElement;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  description?: string;
  emphasized?: boolean;
};

export type ContextMenuItem =
  | { kind: "separator"; id: string }
  | (ContextMenuAction & (
      | { kind?: "action"; checked?: boolean; onSelect: () => void }
      | { kind: "radio"; checked: boolean; onSelect: () => void }
      | { kind: "submenu"; items: ContextMenuItem[] }
    ));

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
  label?: string;
  heading?: string;
  variant?: 'artboard-group' | 'page-actions';
  align?: 'end';
  trigger?: HTMLButtonElement;
  source?: Element;
  input?: 'pointer' | 'keyboard';
  restoreFocusOnSelect?: boolean;
  loadItems?: (signal: AbortSignal) => Promise<ContextMenuItem[]>;
}

type PresentedMenu = ContextMenuState & {
  modalAnchor?: { element: Element; rect: DOMRect };
  parent?: PresentedMenu;
};

function placeContextMenu(menu: PresentedMenu, popup: HTMLElement) {
  const margin = 8;
  const { clientWidth, clientHeight } = popup.ownerDocument.documentElement;
  const anchor = menu.trigger?.getBoundingClientRect();
  const initial = menu.modalAnchor?.rect;
  const current = menu.modalAnchor?.element.getBoundingClientRect();
  const anchorX = menu.x + (current && initial ? current.left - initial.left : 0);
  const anchorY = menu.y + (current && initial ? current.top - initial.top : 0);
  const { offsetWidth: width, offsetHeight: height } = popup;
  const preferredX = menu.align === 'end' ? (anchor?.right ?? anchorX) - width : anchorX;
  const above = anchor && anchor.top - (anchorY - anchor.bottom) - height;
  const preferredY = anchorY + height > clientHeight - margin && above !== undefined && above >= margin ? above : anchorY;
  const x = Math.max(margin, Math.min(preferredX, clientWidth - margin - width));
  const y = Math.max(margin, Math.min(preferredY, clientHeight - margin - height));
  popup.style.left = `${Math.round(x)}px`;
  popup.style.top = `${Math.round(y)}px`;
}

export type ContextMenuResolver = (
  event: MouseEvent, target: EventTarget | null,
) => ContextMenuItem[] | ContextMenuState | "cancel" | null;

interface ContextMenuApi {
  open: (menu: ContextMenuState) => void;
  close: () => void;
  trigger?: HTMLButtonElement;
  registerResolver: (priority: number, resolver: ContextMenuResolver) => () => void;
}

const ContextMenuContext = createContext<ContextMenuApi | null>(null);

export const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
export function formatShortcut(key: string): string {
  return key
    .replace(/\bMod\+/g, IS_MAC ? "⌘" : "Ctrl+")
    .replace(/\bShift\+/g, IS_MAC ? "⇧" : "Shift+")
    .replace(/\bAlt\+/g, IS_MAC ? "⌥" : "Alt+");
}

export function ContextMenuProvider({ children, host }: { children: ReactNode; host?: BrowserHost }) {
  const { portal, visible } = useCanvasSurface();
  const [menu, setMenu] = useState<PresentedMenu | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const keyboardInput = useRef(false);
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const resolversRef = useRef<Array<{ id: number; priority: number; resolver: ContextMenuResolver }>>([]);
  const resolverSeq = useRef(0);

  const close = useCallback(() => {
    const surface = menuRef.current;
    if (surface?.isConnected && surface.matches(":popover-open")) surface.hidePopover();
    setMenu(null);
    setActiveIndex(-1);
  }, []);
  useEffect(() => { if (!visible) close(); }, [visible, close]);

  const open = useCallback((next: ContextMenuState, parent?: PresentedMenu) => {
    invalidatePendingMenuActions();
    if (!next.items.length) {
      setMenu(null);
      return;
    }
    const source = next.trigger ?? next.source ?? document.activeElement;
    const modalAnchor = source?.closest("dialog:modal, [data-modal-id]")
      ? { element: source, rect: source.getBoundingClientRect() }
      : undefined;
    setMenu({ ...next, modalAnchor, parent });
    setKeyboardFocus(next.input ? next.input === 'keyboard' : keyboardInput.current);
    setActiveIndex(-1);
  }, []);

  const registerResolver = useCallback((priority: number, resolver: ContextMenuResolver) => {
    const id = ++resolverSeq.current;
    resolversRef.current = [...resolversRef.current, { id, priority, resolver }].sort(
      (a, b) => b.priority - a.priority,
    );
    return () => {
      resolversRef.current = resolversRef.current.filter((entry) => entry.id !== id);
    };
  }, []);

  useEffect(() => {
    let rightPress: {
      x: number;
      y: number;
      moved: boolean;
      initialTarget: EventTarget | null;
      deferredEvent: MouseEvent | null;
    } | null = null;
    let lastRightDragAt = 0;
    let lastRightRelease: { at: number; target: EventTarget | null } | null = null;

    function resolveTarget(event: MouseEvent, initialTarget: EventTarget | null): EventTarget | null {
      const candidate =
        initialTarget ??
        (lastRightRelease && performance.now() - lastRightRelease.at < 80 ? lastRightRelease.target : null);
      if (
        candidate instanceof Element &&
        event.target instanceof Element &&
        event.target.classList.contains("workspace") &&
        event.target.contains(candidate)
      ) {
        return candidate;
      }
      return event.target;
    }

    function dispatchContextMenu(event: MouseEvent, initialTarget: EventTarget | null) {
      const target = resolveTarget(event, initialTarget);
      const source = target instanceof Element ? target : undefined;
      if (openNativeContextMenu(host, event, source)) {
        close();
        return;
      }
      if (isEditableElement(target)) {
        open({ x: event.clientX, y: event.clientY, items: buildTextInputMenu(target), source, label: localized("Текст") });
        return;
      }
      for (const entry of resolversRef.current) {
        const result = entry.resolver(event, target);
        if (result === "cancel") {
          close();
          return;
        }
        if (!result) continue;
        if (!Array.isArray(result)) { open({ source, ...result }); return; }
        if (result.length > 0) { open({ x: event.clientX, y: event.clientY, items: result, source }); return; }
      }
      close();
    }

    function onWindowPointerDown(event: PointerEvent) {
      keyboardInput.current = false;
      if (event.button !== 2) return;
      rightPress = {
        x: event.clientX,
        y: event.clientY,
        moved: false,
        initialTarget: event.target,
        deferredEvent: null,
      };
    }
    function onWindowPointerMove(event: PointerEvent) {
      if (!rightPress || rightPress.moved) return;
      if (Math.hypot(event.clientX - rightPress.x, event.clientY - rightPress.y) > 4) {
        rightPress.moved = true;
        rightPress.deferredEvent = null;
        lastRightDragAt = performance.now();
        close();
      }
    }
    function onWindowPointerUp(event: PointerEvent) {
      if (event.button !== 2 || !rightPress) return;
      const press = rightPress;
      rightPress = null;
      lastRightRelease = { at: performance.now(), target: press.initialTarget };
      if (press.moved) {
        lastRightDragAt = performance.now();
        return;
      }
      if (press.deferredEvent) {
        dispatchContextMenu(press.deferredEvent, press.initialTarget);
      }
    }
    const onWindowPointerCancel = () => { rightPress = null; };

    function onContextMenu(event: MouseEvent) {
      if (event.target instanceof Element && event.target.closest("[data-local-context-menu]")) return;
      event.preventDefault();
      if (canvasGestureSurface(event.target) || canvasGestureSurface(rightPress?.initialTarget ?? null)) {
        close();
        return;
      }
      if (rightPress?.moved || performance.now() - lastRightDragAt < 80) {
        close();
        return;
      }
      const target = resolveTarget(event, rightPress?.initialTarget ?? null);
      const inCanvasPanSurface =
        target instanceof Element &&
        Boolean(target.closest(".workspace")) &&
        !target.closest("[data-canvas-overlay]");
      if (inCanvasPanSurface && rightPress && (event.buttons & 2) !== 0) {
        rightPress.deferredEvent = event;
        return;
      }
      dispatchContextMenu(event, rightPress?.initialTarget ?? null);
    }

    const onWindowKeyDown = () => { keyboardInput.current = true; };
    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("pointermove", onWindowPointerMove, true);
    window.addEventListener("pointerup", onWindowPointerUp, true);
    window.addEventListener("pointercancel", onWindowPointerCancel, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
      window.removeEventListener("pointerdown", onWindowPointerDown, true);
      window.removeEventListener("pointermove", onWindowPointerMove, true);
      window.removeEventListener("pointerup", onWindowPointerUp, true);
      window.removeEventListener("pointercancel", onWindowPointerCancel, true);
      window.removeEventListener("contextmenu", onContextMenu, true);
    };
  }, [close, open, host]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!menu || !el) return;
    const modalSource = menu.modalAnchor?.element;
    if (typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover(modalSource instanceof HTMLElement ? { source: modalSource } : undefined);
      } catch {
        /* ignore if detached or unsupported */
      }
    }
    const source = modalSource ?? menu.trigger ?? menu.source;
    const stopTheme = observeOverlayTheme(source ?? el.ownerDocument.body, el);
    const place = () => placeContextMenu(menu, el);
    if (!el.contains(el.ownerDocument.activeElement)) el.focus({ preventScroll: true });
    const placementSource = modalSource ?? menu.trigger;
    if (!placementSource) {
      place();
      return stopTheme;
    }
    const stopPlacement = observeOverlayPlacement(placementSource, el, place);
    return () => {
      stopTheme();
      stopPlacement();
    };
  }, [menu]);

  useEffect(() => {
    if (!menu?.loadItems) return;
    const controller = new AbortController();
    const finish = (items: ContextMenuItem[]) => {
      if (controller.signal.aborted) return;
      setMenu(current => current === menu ? { ...menu, items, loadItems: undefined } : current);
    };
    void menu.loadItems(controller.signal).then(finish, () => finish(menu.items));
    return () => controller.abort();
  }, [menu]);

  const activate = useCallback((item: ContextMenuItem, button?: HTMLButtonElement | null) => {
    if (item.kind === 'separator' || item.disabled) return;
    if (item.kind === 'submenu' && menu) {
      const anchor = button?.getBoundingClientRect() ?? menuRef.current?.getBoundingClientRect();
      open({ x: anchor?.right ?? menu.x, y: anchor?.top ?? menu.y, items: item.items,
        heading: item.label, label: item.label, variant: menu.variant,
        source: menu.modalAnchor?.element ?? menu.trigger ?? menu.source }, menu);
    } else if (item.kind !== 'submenu') {
      close();
      if (menu?.modalAnchor && menu.restoreFocusOnSelect !== false) returnMenuFocus(menu);
      item.onSelect();
      if (menu && !menu.modalAnchor && menu.restoreFocusOnSelect !== false) returnMenuFocus(menu);
    }
  }, [menu, open, close]);

  useEffect(() => {
    if (!visible || !menu) return;
    const actionIndices = menu.items.flatMap((item, idx) =>
      item.kind !== "separator" && !item.disabled ? [idx] : [],
    );
    const dismiss = () => {
      if (menu.modalAnchor) returnMenuFocus(menu);
      close();
    };
    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && (menuRef.current?.contains(event.target) ||
        event.type === 'pointerdown' && menu.trigger?.contains(event.target))) return;
      dismiss();
      if (event.type === 'pointerdown' && event.target instanceof Element) {
        restoreFocusAfterPointerDismiss(event.target.ownerDocument, () => returnMenuFocus(menu), event.target);
      }
    };
    const onWindowBlur = () => {
      if (menu.variant === "page-actions" && document.activeElement instanceof HTMLIFrameElement) return;
      dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.activeElement === menuRef.current && event.key.startsWith("Arrow")) setKeyboardFocus(true);
      if (event.key === "Tab" && menu.modalAnchor) {
        // Resume the modal's tab order from the field that opened the menu.
        dismiss();
      } else if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        if (!menu.modalAnchor) returnMenuFocus(menu);
      } else if (event.key === "ArrowDown" && actionIndices.length) {
        event.preventDefault();
        setActiveIndex((curr) => {
          const pos = actionIndices.indexOf(curr);
          return actionIndices[(pos + 1) % actionIndices.length] ?? -1;
        });
      } else if (event.key === "ArrowUp" && actionIndices.length) {
        event.preventDefault();
        setActiveIndex((curr) => {
          const pos = actionIndices.indexOf(curr);
          return actionIndices[pos <= 0 ? actionIndices.length - 1 : pos - 1] ?? -1;
        });
      } else if (event.key === 'ArrowLeft' && menu.parent) {
        event.preventDefault();
        invalidatePendingMenuActions();
        setMenu(menu.parent);
        setActiveIndex(-1);
      } else if ((event.key === "Enter" || event.key === " " || event.key === 'ArrowRight') && activeIndex >= 0) {
        const item = menu.items[activeIndex];
        if (item && item.kind !== "separator" && !item.disabled && (event.key !== 'ArrowRight' || item.kind === 'submenu')) {
          event.preventDefault();
          activate(item);
        }
      }
    };
    if (!menu.modalAnchor) {
      document.addEventListener("pointerdown", closeOutside, true);
      document.addEventListener("wheel", closeOutside, true);
    }
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    if (!menu.modalAnchor) window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("wheel", closeOutside, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("resize", close);
    };
  }, [visible, menu, activeIndex, close, activate]);

  useOverlayDismissal({
    document: visible ? menu?.modalAnchor?.element.ownerDocument ?? null : null,
    contains: target => Boolean(menuRef.current?.contains(target) || menu?.trigger?.contains(target)),
    onDismiss: reason => {
      if (menu && reason === "escape") returnMenuFocus(menu);
      if (menu?.modalAnchor && reason === "outside") {
        restoreFocusAfterPointerDismiss(menu.modalAnchor.element.ownerDocument, () => returnMenuFocus(menu));
      }
      close();
    },
  });

  const source = visible && menu ? menu.modalAnchor?.element ?? menu.trigger ?? menu.source ?? document.activeElement : null;
  const portalContainer = source ? overlayPortal(source, portal) : null;

  return (
    <ContextMenuContext.Provider value={{ open, close, registerResolver, trigger: menu?.trigger }}>
      {children}
      {menu && portalContainer &&
        createPortal(
          <div
            ref={menuRef}
            popover="manual"
            className={`design-context-menu helpra-context-menu helpra-anchored-overlay${menu.variant ? ' context-menu-' + menu.variant : ''}`}
            role="menu"
            tabIndex={-1}
            data-keyboard-focus={keyboardFocus ? "" : undefined}
            aria-activedescendant={activeIndex >= 0 ? `${menuId}-${activeIndex}` : undefined}
            aria-label={menu.label ?? localized("Контекстное меню")}
            aria-busy={Boolean(menu.loadItems) || undefined}
            data-modal-portal={source?.closest("[data-modal-id]")?.getAttribute("data-modal-id") ?? undefined}
            data-testid="helpra-context-menu"
            data-canvas-overlay=""
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(event) => event.preventDefault()}
            onPointerDown={() => setKeyboardFocus(false)}
          >
            {menu.heading && <div className="helpra-context-menu__header" role="presentation">{menu.heading}</div>}
            {menu.items.map((item, idx) => {
              if (item.kind === "separator") {
                return <div key={item.id} className="helpra-context-menu__separator" role="separator" />;
              }
              const radio = item.kind === "radio";
              const leadingIcon = !radio && item.kind !== 'submenu' && item.checked ? "check" : item.icon;
              return (
                <Button variant="ghost" size="sm"
                  key={item.id}
                  id={`${menuId}-${idx}`}
                  type="button"
                  role={radio ? "menuitemradio" : "menuitem"}
                  tabIndex={-1}
                  aria-checked={radio ? item.checked : undefined}
                  aria-description={item.description}
                  data-tooltip={item.description}
                  data-tooltip-passive={item.description ? "" : undefined}
                  aria-haspopup={item.kind === 'submenu' ? 'menu' : undefined}
                  disabled={item.disabled}
                  className={`helpra-context-menu__item ${item.danger ? "danger" : ""} ${idx === activeIndex ? "active" : ""} ${item.emphasized ? 'emphasized' : ''}`}
                  onPointerEnter={() => !item.disabled && setActiveIndex(idx)}
                  onClick={event => activate(item, event.currentTarget)}
                >
                  <span className="design-context-item-icon helpra-context-item-icon" aria-hidden="true">
                    {typeof leadingIcon === "string" ? <Icon name={leadingIcon} size={14} /> : leadingIcon}
                  </span>
                  <span className="helpra-context-menu__label helpra-context-item-label">{item.label}</span>
                  {item.shortcut && <kbd className="helpra-context-menu__shortcut">{item.shortcut}</kbd>}
                  {item.kind === 'submenu' && <Icon name="arrow" size={12} />}
                  {radio && item.checked && (
                    <span className="design-context-item-icon helpra-context-item-check" aria-hidden="true"><Icon name="check" size={14} /></span>
                  )}
                </Button>
              );
            })}
          </div>,
          portalContainer,
        )}
    </ContextMenuContext.Provider>
  );
}

export function useContextMenu() {
  return useContext(ContextMenuContext);
}

export function useContextMenuResolver(priority: number, resolver: ContextMenuResolver) {
  const ctx = useContextMenu();
  const resolverRef = useRef(resolver);
  resolverRef.current = resolver;
  useEffect(() => {
    if (!ctx) return;
    return ctx.registerResolver(priority, (event, target) => resolverRef.current(event, target));
  }, [ctx, priority]);
}
