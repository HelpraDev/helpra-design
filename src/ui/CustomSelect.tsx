import { Select, type SelectControl, type SelectProps } from "@helpra/ui/primitives";
import { useEffect, useRef, type RefObject } from "react";
import { useCanvasSurface } from "./external/canvas-surface.js";
import { localized } from "./localizedCopy.js";
import "./select-inline.css";

export type { SelectOption } from "@helpra/ui/primitives";

type SelectFieldProps = Omit<SelectProps, "onChange" | "onValueChange" | "portalContainer"> & {
  onChange: (value: string) => void;
  controlRef?: RefObject<SelectControl | null>;
  appearance?: "inline";
  popupHeight?: number;
  "data-testid"?: string;
};

export function CustomSelect({ onChange, controlRef, placeholder = localized("Выбрать…"), appearance, popupHeight, className, containerClassName, ...props }: SelectFieldProps) {
  const { portal } = useCanvasSurface();
  const internalControl = useRef<SelectControl>(null);
  const control = controlRef ?? internalControl;
  useEffect(() => {
    const anchor = control.current;
    if (!anchor) return;
    const document = anchor.ownerDocument;
    let popup: HTMLElement | null = null;
    const position = () => {
      if (popup && popupHeight) positionCappedPopup(anchor, popup, popupHeight);
    };
    const style = new MutationObserver(position);
    const modal = popupHeight ? anchor.closest(".helpra-modal") : null;
    const layout = modal ? new ResizeObserver(position) : undefined;
    if (modal) layout?.observe(modal);
    const resize = new ResizeObserver(([entry]) => {
      const listbox = entry?.target;
      position();
      const active = document.getElementById(anchor.getAttribute("aria-activedescendant") ?? "");
      if (!(listbox instanceof HTMLElement) || !active || !listbox.contains(active)) return;
      const menu = listbox.getBoundingClientRect();
      const option = active.getBoundingClientRect();
      if (option.top < menu.top) listbox.scrollTop -= menu.top - option.top;
      else if (option.bottom > menu.bottom) listbox.scrollTop += option.bottom - menu.bottom;
    });
    const controls = new MutationObserver(() => {
      resize.disconnect();
      style.disconnect();
      popup = document.getElementById(anchor.getAttribute("aria-controls") ?? "");
      if (popup) {
        const insideModal = anchor.closest("[data-modal-id], [data-modal-portal], dialog[open], [aria-modal='true']");
        popup.toggleAttribute("data-canvas-overlay", !insideModal && Boolean(anchor.closest(".canvas-view, [data-canvas-overlay]")));
        resize.observe(popup);
        if (popupHeight) style.observe(popup, { attributes: true, attributeFilter: ["style"] });
        position();
      }
    });
    // The package reveals the active option on keyboard moves. Keep it visible
    // when the portaled listbox becomes shorter without changing selection.
    controls.observe(anchor, { attributeFilter: ["aria-controls"] });
    return () => { controls.disconnect(); resize.disconnect(); style.disconnect(); layout?.disconnect(); };
  }, [control, popupHeight]);
  return <Select {...props} ref={control} containerClassName={[containerClassName, className, appearance && "select-inline"].filter(Boolean).join(" ")} placeholder={placeholder} onValueChange={onChange}
    portalContainer={portal} />;
}

function positionCappedPopup(anchor: HTMLElement, popup: HTMLElement, limit: number) {
  // The package's native placement measures the entire scrollable list. Keep
  // horizontal placement and align this compact list using its visible height.
  const nativeTop = Number.parseFloat(popup.style.top);
  const viewportHeight = anchor.ownerDocument.defaultView?.innerHeight;
  if (!Number.isFinite(nativeTop) || !viewportHeight) return;
  const { top, bottom } = anchor.getBoundingClientRect();
  const gap = 4, edge = 8;
  const above = Math.max(0, top - gap - edge);
  const below = Math.max(0, viewportHeight - bottom - gap - edge);
  const preferred = Math.min(limit, popup.scrollHeight);
  const opensAbove = below < preferred && above > below;
  const height = Math.floor(Math.min(preferred, opensAbove ? above : below));
  const y = opensAbove ? top - gap - height : bottom + gap;
  const cap = height + "px";
  const offset = y - nativeTop + "px";
  if (popup.style.getPropertyValue("--select-popup-height") !== cap) popup.style.setProperty("--select-popup-height", cap);
  if (popup.style.getPropertyValue("--select-popup-offset") !== offset) popup.style.setProperty("--select-popup-offset", offset);
}

export function CustomCombobox(props: SelectFieldProps & Pick<React.InputHTMLAttributes<HTMLInputElement>, "maxLength">) {
  return <CustomSelect {...props} searchable allowCustomValue />;
}
