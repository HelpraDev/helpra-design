import { localized } from "./localizedCopy.js";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "./primitives.js";
import "./custom-select.css";

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

function placeMenu(trigger: HTMLElement, menu: HTMLElement) {
  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  const gap = 4;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const width = Math.max(rect.width, Math.min(280, vw - margin * 2));
  menu.style.minWidth = `${Math.round(rect.width)}px`;
  menu.style.maxWidth = `${Math.max(Math.round(width), Math.round(vw - margin * 2))}px`;
  const menuRect = menu.getBoundingClientRect();
  const belowSpace = vh - rect.bottom - gap - margin;
  const aboveSpace = rect.top - gap - margin;
  const openAbove = menuRect.height > belowSpace && aboveSpace > belowSpace;
  const top = openAbove
    ? Math.max(margin, rect.top - gap - Math.min(menuRect.height, aboveSpace))
    : Math.min(vh - margin - Math.min(menuRect.height, Math.max(80, belowSpace)), rect.bottom + gap);
  const left = Math.max(margin, Math.min(rect.left, vw - menuRect.width - margin));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(openAbove ? aboveSpace : belowSpace)))}px`;
}

export function CustomSelect({
  value,
  options,
  onChange,
  disabled = false,
  placeholder = localized("Выбрать…"),
  className = "",
  id,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  id?: string;
  "aria-label"?: string;
  "data-testid"?: string;
}) {
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState<number>(-1);
  const selected = options.find((opt) => opt.value === value);

  const enabledIndices = useMemo(
    () => options.flatMap((opt, idx) => (opt.disabled ? [] : [idx])),
    [options],
  );

  useEffect(() => {
    if (!open) return;
    const currentIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    setHighlighted(currentIdx >= 0 ? currentIdx : (enabledIndices[0] ?? -1));
  }, [open, options, value, enabledIndices]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !menuRef.current) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    const place = () => placeMenu(trigger, menu);
    place();
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    observer.observe(trigger);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  function moveHighlight(delta: 1 | -1) {
    if (!enabledIndices.length) return;
    const pos = enabledIndices.indexOf(highlighted);
    const nextPos = pos < 0 ? 0 : (pos + delta + enabledIndices.length) % enabledIndices.length;
    const next = enabledIndices[nextPos];
    if (next !== undefined) setHighlighted(next);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) setOpen(true);
      else moveHighlight(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) setOpen(true);
      else moveHighlight(-1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (highlighted >= 0) {
        const opt = options[highlighted];
        if (opt && !opt.disabled) {
          onChange(opt.value);
          setOpen(false);
        }
      }
    } else if (event.key === "Tab" && open) {
      setOpen(false);
    }
  }

  const portalTarget = triggerRef.current?.closest("dialog[open]") ?? document.body;

  return (
    <div className={`helpra-select-wrap ${className}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        data-testid={testId}
        disabled={disabled}
        className={`helpra-select-trigger ${open ? "open" : ""}`}
        onClick={() => !disabled && setOpen((curr) => !curr)}
        onKeyDown={handleKeyDown}
      >
        <span className={`truncate ${selected ? "" : "placeholder"}`}>
          {selected?.label ?? placeholder}
        </span>
        <span className="helpra-select-chevron" aria-hidden="true">
          <Icon name="arrow" size={12} />
        </span>
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            className="helpra-select-menu"
            data-canvas-overlay=""
          >
            {options.map((opt, index) => {
              const isSelected = opt.value === value;
              const isActive = index === highlighted;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={opt.disabled}
                  className={`helpra-select-option ${isSelected ? "selected" : ""} ${isActive ? "active" : ""}`}
                  onPointerEnter={() => !opt.disabled && setHighlighted(index)}
                  onClick={() => {
                    if (opt.disabled) return;
                    onChange(opt.value);
                    setOpen(false);
                    triggerRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <span className="helpra-select-option-copy">
                    <span className="truncate">{opt.label}</span>
                    {opt.description && <small className="truncate">{opt.description}</small>}
                  </span>
                  {isSelected && <Icon name="check" size={13} />}
                </button>
              );
            })}
          </div>,
          portalTarget,
        )}
    </div>
  );
}

export function CustomCombobox({
  value,
  suggestions,
  onChange,
  placeholder,
  required,
  autoFocus,
  disabled = false,
  className = "",
  "aria-label": ariaLabel,
}: {
  value: string;
  suggestions: readonly string[];
  onChange: (value: string) => void;
  placeholder?: string;
  required?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(-1);

  const filtered = useMemo(() => {
    const query = value.trim().toLowerCase();
    return suggestions.filter((item) => !query || item.toLowerCase().includes(query));
  }, [suggestions, value]);

  const showMenu = open && filtered.length > 0 && !disabled;

  useLayoutEffect(() => {
    if (!showMenu || !inputRef.current || !menuRef.current) return;
    const input = inputRef.current;
    const menu = menuRef.current;
    const place = () => placeMenu(input, menu);
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [showMenu, filtered.length]);

  useEffect(() => {
    if (!showMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (inputRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [showMenu]);

  const portalTarget = inputRef.current?.closest("dialog[open]") ?? document.body;

  return (
    <div className={`helpra-combobox-wrap ${className}`}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showMenu}
        aria-controls={showMenu ? listId : undefined}
        aria-label={ariaLabel}
        autoComplete="off"
        autoFocus={autoFocus}
        required={required}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onFocus={() => suggestions.length > 0 && setOpen(true)}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
          setHighlighted(-1);
        }}
        onKeyDown={(event) => {
          if (!showMenu) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setHighlighted((curr) => (curr + 1) % filtered.length);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setHighlighted((curr) => (curr <= 0 ? filtered.length - 1 : curr - 1));
          } else if (event.key === "Enter" && highlighted >= 0) {
            const pick = filtered[highlighted];
            if (pick) {
              event.preventDefault();
              onChange(pick);
              setOpen(false);
            }
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }
        }}
      />
      {showMenu &&
        createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            className="helpra-select-menu"
            data-canvas-overlay=""
          >
            {filtered.map((item, idx) => (
              <button
                key={item}
                type="button"
                role="option"
                aria-selected={item === value}
                className={`helpra-select-option ${item === value ? "selected" : ""} ${idx === highlighted ? "active" : ""}`}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => {
                  onChange(item);
                  setOpen(false);
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                <span className="truncate">{item}</span>
              </button>
            ))}
          </div>,
          portalTarget,
        )}
    </div>
  );
}
