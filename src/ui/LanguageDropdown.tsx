import { useCallback, useRef } from "react";
import { Button, Icon } from "./primitives.js";
import { usePopover } from "./usePopover.js";
import { setLanguage, useWorkbenchLanguage } from "./workbenchI18n.js";
import "./language-dropdown.css";

const languages = [
  { id: "en", label: "English" },
  { id: "ru", label: "Русский" },
] as const;

export function LanguageDropdown() {
  const { language, t } = useWorkbenchLanguage();
  const editing = useRef<HTMLElement | null>(null);
  const restoreFocus = useCallback(() => {
    const field = editing.current;
    editing.current = null;
    return field?.isConnected ? field : null;
  }, []);
  const menu = usePopover(CSS.supports("position-area: bottom span-left"), { restoreFocus });
  const code = language.toUpperCase();
  const open = menu.trigger["aria-expanded"];

  return (
    <div className="home-lang-switch header-split-control" onKeyDown={event => {
      if (!open || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      menu.close();
    }}>
      <Button {...menu.trigger} variant="ghost" className="language-trigger"
        aria-label={`${t("language")} · ${code}`}
        onMouseDown={() => {
          if (open) return;
          const active = document.activeElement;
          editing.current = active instanceof HTMLElement && active.closest("[data-review-composer]") ? active : null;
        }}
        onClick={event => {
          if (open) {
            event.preventDefault();
            menu.close();
            return;
          }
          event.currentTarget.focus({ preventScroll: true });
          menu.trigger.onClick?.();
        }}>
        {code}
        <span className="chooser-chevron"><Icon name="arrow" size={10} /></span>
      </Button>
      <div {...menu.panel} className="popover-panel language-menu" role="group" aria-label={t("language")}>
        {languages.map(({ id, label }) => (
          <Button key={id} variant="ghost" className={id === language ? "tool-active" : ""}
            aria-current={id === language ? "true" : undefined}
            onClick={() => {
              setLanguage(id);
              menu.close();
            }}>{label}</Button>
        ))}
      </div>
    </div>
  );
}
