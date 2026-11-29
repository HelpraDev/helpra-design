import { localized } from "./localizedCopy.js";
import type { BrowserHost } from "./browserHost.js";
import type { EmbedContextMenuKind } from "../embed/types.js";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./primitives.js";
import {
  buildPreviewEditableMenu,
  buildTextInputMenu,
  invalidatePendingMenuActions,
  isEditableElement,
} from "./contextMenuEditable.js";
import "./context-menu.css";

export { buildPreviewEditableMenu };

export type ContextMenuItem =
  | { kind: "separator"; id: string }
  | { kind: "label"; id: string; text: string }
  | {
      kind?: "action";
      id: string;
      label: string;
      icon?: IconName;
      shortcut?: string;
      checked?: boolean;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    };

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
  label?: string;
}

export type ContextMenuResolver = (
  event: MouseEvent,
  target: EventTarget | null,
) => ContextMenuItem[] | "cancel" | null;

interface ContextMenuApi {
  open: (menu: ContextMenuState) => void;
  close: () => void;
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
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const menuRef = useRef<HTMLDivElement>(null);
  const resolversRef = useRef<Array<{ id: number; priority: number; resolver: ContextMenuResolver }>>([]);
  const resolverSeq = useRef(0);

  const close = useCallback(() => {
    setMenu(null);
    setActiveIndex(-1);
  }, []);

  const open = useCallback((next: ContextMenuState) => {
    invalidatePendingMenuActions();
    if (!next.items.length) {
      setMenu(null);
      return;
    }
    setMenu(next);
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
      if (host?.snapshot().capabilities.nativeContextMenu && host.bridge.contextMenu) {
        const board = target instanceof Element ? target.closest<HTMLElement>("[data-artboard-id]") : null;
        const thread = target instanceof Element ? target.closest<HTMLElement>("[data-thread-id]") : null;
        const project = target instanceof Element ? target.closest<HTMLElement>("[data-working-copy-id]") : null;
        const kind: EmbedContextMenuKind = isEditableElement(target) ? "text_input"
          : thread ? "comment_thread" : board ? "artboard" : project ? "home_item" : "empty_canvas";
        const targetId = thread?.dataset.threadId ?? board?.dataset.artboardId ?? project?.dataset.workingCopyId;
        host.bridge.contextMenu({ kind, x: event.clientX, y: event.clientY, targetId });
        close();
        return;
      }
      if (isEditableElement(target)) {
        open({ x: event.clientX, y: event.clientY, items: buildTextInputMenu(target), label: localized("Текст") });
        return;
      }
      for (const entry of resolversRef.current) {
        const result = entry.resolver(event, target);
        if (result === "cancel") {
          close();
          return;
        }
        if (result && result.length > 0) {
          open({ x: event.clientX, y: event.clientY, items: result });
          return;
        }
      }
      close();
    }

    function onWindowPointerDown(event: PointerEvent) {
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
    function onWindowPointerCancel() {
      rightPress = null;
    }

    function onContextMenu(event: MouseEvent) {
      event.preventDefault();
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

    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("pointermove", onWindowPointerMove, true);
    window.addEventListener("pointerup", onWindowPointerUp, true);
    window.addEventListener("pointercancel", onWindowPointerCancel, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => {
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
    if (typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        /* ignore if detached or unsupported */
      }
    }
    const margin = 8;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const rect = el.getBoundingClientRect();
    const x = menu.x + rect.width > vw - margin
      ? Math.max(margin, menu.x - rect.width)
      : Math.max(margin, menu.x);
    const y = menu.y + rect.height > vh - margin
      ? Math.max(margin, menu.y - rect.height)
      : Math.max(margin, menu.y);
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const actionIndices = menu.items.flatMap((item, idx) =>
      item.kind !== "separator" && item.kind !== "label" && !item.disabled ? [idx] : [],
    );
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close();
    };
    const onWheel = () => close();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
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
      } else if (event.key === "Enter" && activeIndex >= 0) {
        const item = menu.items[activeIndex];
        if (item && item.kind !== "separator" && item.kind !== "label" && !item.disabled) {
          event.preventDefault();
          close();
          item.onSelect();
        }
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("wheel", onWheel, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("wheel", onWheel, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", close);
    };
  }, [menu, activeIndex, close]);

  const portalContainer =
    menu && typeof document !== "undefined"
      ? (Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]")).at(-1) ?? document.body)
      : null;

  return (
    <ContextMenuContext.Provider value={{ open, close, registerResolver }}>
      {children}
      {menu && portalContainer &&
        createPortal(
          <div
            ref={menuRef}
            popover="manual"
            className="helpra-context-menu"
            role="menu"
            aria-label={menu.label ?? localized("Контекстное меню")}
            data-testid="helpra-context-menu"
            data-canvas-overlay=""
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(event) => event.preventDefault()}
          >
            {menu.items.map((item, idx) => {
              if (item.kind === "separator") {
                return <div key={item.id} className="helpra-context-sep" role="separator" />;
              }
              if (item.kind === "label") {
                return <div key={item.id} className="helpra-context-label">{item.text}</div>;
              }
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  className={`helpra-context-item ${item.danger ? "danger" : ""} ${idx === activeIndex ? "active" : ""}`}
                  onPointerEnter={() => !item.disabled && setActiveIndex(idx)}
                  onClick={() => {
                    if (item.disabled) return;
                    close();
                    item.onSelect();
                  }}
                >
                  <span className="helpra-context-item-icon" aria-hidden="true">
                    {item.checked ? (
                      <Icon name="check" size={14} />
                    ) : item.icon ? (
                      <Icon name={item.icon} size={14} />
                    ) : null}
                  </span>
                  <span className="helpra-context-item-label">{item.label}</span>
                  {item.shortcut && <kbd className="helpra-context-shortcut">{item.shortcut}</kbd>}
                </button>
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
