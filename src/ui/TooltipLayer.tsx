import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import "./tooltip.css";

const margin = 8;
const hoverDelay = 350;
const leaveDelay = 130;

function trigger(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>("[data-tooltip]") : null;
}

function describe(anchor: HTMLElement, id: string, add: boolean) {
  const ids = new Set(anchor.getAttribute("aria-describedby")?.split(/\s+/).filter(Boolean));
  if (add) ids.add(id);
  else ids.delete(id);
  if (ids.size) anchor.setAttribute("aria-describedby", [...ids].join(" "));
  else anchor.removeAttribute("aria-describedby");
}

function position(anchor: HTMLElement, tooltip: HTMLElement): boolean {
  const box = anchor.getBoundingClientRect();
  const view = window.visualViewport;
  const x = view?.offsetLeft ?? 0;
  const y = view?.offsetTop ?? 0;
  const right = x + (view?.width ?? document.documentElement.clientWidth);
  const bottom = y + (view?.height ?? document.documentElement.clientHeight);
  if (!box.width || !box.height || box.right <= x || box.bottom <= y || box.left >= right || box.top >= bottom) return false;
  const { width, height } = tooltip.getBoundingClientRect();
  const left = box.left + (box.width - width) / 2;
  const below = box.bottom + margin;
  const top = below + height + margin <= bottom ? below : box.top - height - margin;
  tooltip.style.left = `${Math.max(x + margin, Math.min(left, right - width - margin))}px`;
  tooltip.style.top = `${Math.max(y + margin, Math.min(top, bottom - height - margin))}px`;
  return true;
}

/** One top-layer tooltip for editor chrome, drawers, menus and modal controls. */
export function TooltipLayer() {
  const id = useId();
  const popup = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = popup.current;
    if (!element) return;
    const tooltip: HTMLDivElement = element;
    let shown: HTMLElement | null = null;
    let hovered: HTMLElement | null = null;
    let focused: HTMLElement | null = null;
    let dismissed: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listeners = new AbortController();
    const observe = new MutationObserver(() => {
      if (!shown) return;
      const label = shown.isConnected ? shown.dataset.tooltip : undefined;
      if (!label?.trim()) hide();
      else if (tooltip.textContent !== label) { tooltip.textContent = label; reposition(); }
    });

    function hide() {
      clearTimeout(timer);
      observe.disconnect();
      if (!shown) return;
      describe(shown, id, false);
      shown = null;
      delete tooltip.dataset.visible;
      if (typeof tooltip.hidePopover === "function" && tooltip.matches(":popover-open")) tooltip.hidePopover();
      tooltip.hidden = true;
    }

    function reposition() {
      if (shown && !position(shown, tooltip)) hide();
    }

    function show(anchor: HTMLElement) {
      if (!anchor.isConnected || !anchor.dataset.tooltip?.trim()) return;
      shown = anchor;
      tooltip.textContent = anchor.dataset.tooltip;
      tooltip.hidden = false;
      if (typeof tooltip.showPopover === "function") tooltip.showPopover();
      if (!position(anchor, tooltip)) { hide(); return; }
      tooltip.dataset.visible = "";
      describe(anchor, id, true);
      observe.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-tooltip"] });
    }

    const request = (anchor: HTMLElement | null, delay: number) => {
      clearTimeout(timer);
      if (anchor === shown || (anchor === dismissed && anchor !== null)) return;
      if (anchor) {
        hide();
        timer = setTimeout(() => show(anchor), delay);
      } else if (shown) timer = setTimeout(hide, delay);
    };
    const listen = { capture: true, signal: listeners.signal };
    document.addEventListener("pointerover", event => {
      if (event.pointerType === "touch") return;
      if (event.target instanceof Node && tooltip.contains(event.target)) { clearTimeout(timer); return; }
      const next = trigger(event.target);
      if (next === hovered) return;
      hovered = next;
      if (dismissed !== next) dismissed = null;
      request(hovered ?? focused, hoverDelay);
    }, listen);
    document.addEventListener("pointerout", event => {
      if (event.pointerType === "touch" || (event.relatedTarget instanceof Node && tooltip.contains(event.relatedTarget))) return;
      const next = trigger(event.relatedTarget);
      if (next === hovered && !(event.target instanceof Node && tooltip.contains(event.target))) return;
      hovered = next;
      if (dismissed !== next) dismissed = null;
      request(hovered ?? focused, next ? hoverDelay : leaveDelay);
    }, listen);
    document.addEventListener("focusin", event => {
      focused = event.target instanceof Element && event.target.matches(":focus-visible") ? trigger(event.target) : null;
      dismissed = null;
      if (focused) request(focused, 0);
    }, listen);
    document.addEventListener("focusout", () => {
      focused = null;
      request(hovered, leaveDelay);
    }, listen);
    const dismiss = () => { dismissed = shown ?? hovered ?? focused; hide(); };
    document.addEventListener("pointerdown", dismiss, listen);
    document.addEventListener("keydown", event => { if (event.key === "Escape") dismiss(); }, listen);
    window.addEventListener("scroll", reposition, listen);
    window.addEventListener("resize", reposition, listen);
    window.visualViewport?.addEventListener("resize", reposition, listen);
    return () => { listeners.abort(); hide(); };
  }, [id]);

  return createPortal(<div ref={popup} id={id} className="helpra-tooltip" role="tooltip" popover="manual" hidden />, document.body);
}
