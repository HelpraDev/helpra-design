import { localized } from "./localizedCopy.js";
import type { ContextMenuItem, ContextMenuState } from "./ContextMenu.js";

const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

let pendingMenuActionEpoch = 0;

export function invalidatePendingMenuActions(): void {
  pendingMenuActionEpoch += 1;
}

export function returnMenuFocus(menu: Pick<ContextMenuState, "trigger" | "source"> & { modalAnchor?: { element: Element } }): void {
  const target = menu.trigger ?? menu.modalAnchor?.element ??
    menu.source?.closest("button, [href], input, textarea, [tabindex]");
  if (target instanceof HTMLElement) target.focus({ preventScroll: true });
}

const pointerFocusTarget = 'button, a[href], input, textarea, select, summary, label, iframe, [role="button"], [tabindex]:not([tabindex^="-"]), [contenteditable]:not([contenteditable="false"])';

export function restoreFocusAfterPointerDismiss(doc: Document, restore: () => void, clicked?: Element): void {
  if (clicked?.closest(pointerFocusTarget)) return;
  // Wait for the pointer's native focus action and any new menu to settle.
  doc.defaultView?.requestAnimationFrame(() => {
    const active = doc.activeElement;
    // A blank canvas may receive native focus without being an interactive control.
    const focusedBackground = clicked && active?.contains(clicked) &&
      active.matches('[tabindex="-1"]') && !active.matches(pointerFocusTarget);
    if (active === doc.body || focusedBackground) restore();
  });
}

function runWhileGestureActive<T>(task: Promise<T>, onResolved: (value: T) => void): void {
  const epoch = ++pendingMenuActionEpoch;
  let cancelled = false;
  const cleanup = () => {
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("contextmenu", onContextMenu, true);
  };
  const cancel = () => {
    cancelled = true;
    cleanup();
  };
  const onFocusIn = (event: FocusEvent) => {
    if (event.target instanceof Element && !event.target.closest('[data-testid="helpra-context-menu"]')) {
      cancel();
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Element && !event.target.closest('[data-testid="helpra-context-menu"]')) {
      cancel();
    }
  };
  const onKeyDown = () => cancel();
  const onContextMenu = () => cancel();

  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("contextmenu", onContextMenu, true);
  void task
    .then((value) => {
      cleanup();
      if (cancelled || pendingMenuActionEpoch !== epoch) return;
      onResolved(value);
    })
    .catch(() => {
      cleanup();
    });
}

function fmtShortcut(key: string): string {
  return key
    .replace(/\bMod\+/g, IS_MAC ? "⌘" : "Ctrl+")
    .replace(/\bShift\+/g, IS_MAC ? "⇧" : "Shift+")
    .replace(/\bAlt\+/g, IS_MAC ? "⌥" : "Alt+");
}

export function isEditableElement(
  target: EventTarget | null,
): target is HTMLInputElement | HTMLTextAreaElement | HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  );
}

export function buildTextInputMenu(target: HTMLElement): ContextMenuItem[] {
  const isInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  const readOnly = isInput ? target.readOnly || target.disabled : !target.isContentEditable;
  const selection = isInput
    ? target.value.slice(target.selectionStart ?? 0, target.selectionEnd ?? 0)
    : (window.getSelection()?.toString() ?? "");
  const hasSelection = selection.length > 0;

  return [
    {
      id: "text-cut",
      label: localized("Вырезать"),
      shortcut: fmtShortcut("Mod+X"),
      disabled: readOnly || !hasSelection,
      onSelect: () => {
        target.focus();
        if (selection) void navigator.clipboard?.writeText(selection).catch(() => undefined);
        document.execCommand("cut");
      },
    },
    {
      id: "text-copy",
      label: localized("Копировать"),
      shortcut: fmtShortcut("Mod+C"),
      disabled: !hasSelection,
      onSelect: () => {
        target.focus();
        if (selection) void navigator.clipboard?.writeText(selection).catch(() => undefined);
        else document.execCommand("copy");
      },
    },
    {
      id: "text-paste",
      label: localized("Вставить"),
      shortcut: fmtShortcut("Mod+V"),
      disabled: readOnly,
      onSelect: () => {
        target.focus();
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (!text) return;
            if (isInput) {
              const start = target.selectionStart ?? target.value.length;
              const end = target.selectionEnd ?? target.value.length;
              const next = target.value.slice(0, start) + text + target.value.slice(end);
              const proto =
                target instanceof HTMLTextAreaElement
                  ? HTMLTextAreaElement.prototype
                  : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              setter?.call(target, next);
              target.setSelectionRange(start + text.length, start + text.length);
              target.dispatchEvent(new Event("input", { bubbles: true }));
            } else {
              document.execCommand("insertText", false, text);
            }
          })
          .catch(() => {
            document.execCommand("paste");
          });
      },
    },
    { kind: "separator", id: "text-sep" },
    {
      id: "text-select-all",
      label: localized("Выделить всё"),
      shortcut: fmtShortcut("Mod+A"),
      onSelect: () => {
        target.focus();
        if (isInput) target.select();
        else document.execCommand("selectAll");
      },
    },
  ];
}

export function buildPreviewEditableMenu(
  event: {
    selectedText: string;
    menuId?: string;
    editableReadOnly?: boolean;
    editableHasSelection?: boolean;
    selectionTruncated?: boolean;
  },
  onEditAction?: (action: "cut" | "copy" | "paste" | "selectAll", text?: string, menuId?: string) => void,
): ContextMenuItem[] {
  const readOnly = Boolean(event.editableReadOnly);
  const hasSelection = event.editableHasSelection ?? Boolean(event.selectedText);
  const menuId = event.menuId;
  return [
    {
      id: "iframe-cut",
      label: localized("Вырезать"),
      shortcut: fmtShortcut("Mod+X"),
      disabled: readOnly || !hasSelection || Boolean(event.selectionTruncated),
      onSelect: () => {
        if (!event.selectedText || !navigator.clipboard?.writeText) return;
        runWhileGestureActive(navigator.clipboard.writeText(event.selectedText), () => {
          onEditAction?.("cut", undefined, menuId);
        });
      },
    },
    {
      id: "iframe-copy",
      label: localized("Копировать"),
      shortcut: fmtShortcut("Mod+C"),
      disabled: !hasSelection,
      onSelect: () => {
        if (!event.selectedText) return;
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(event.selectedText).catch(() => {
            onEditAction?.("copy", undefined, menuId);
          });
        } else {
          onEditAction?.("copy", undefined, menuId);
        }
      },
    },
    {
      id: "iframe-paste",
      label: localized("Вставить"),
      shortcut: fmtShortcut("Mod+V"),
      disabled: readOnly,
      onSelect: () => {
        if (!navigator.clipboard?.readText) {
          onEditAction?.("paste", undefined, menuId);
          return;
        }
        runWhileGestureActive(navigator.clipboard.readText(), (text) => {
          if (!text) return;
          onEditAction?.("paste", text, menuId);
        });
      },
    },
    { kind: "separator", id: "iframe-text-sep" },
    {
      id: "iframe-select-all",
      label: localized("Выделить всё"),
      shortcut: fmtShortcut("Mod+A"),
      onSelect: () => onEditAction?.("selectAll", undefined, menuId),
    },
  ];
}
