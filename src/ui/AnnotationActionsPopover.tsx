import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { observeOverlayPlacement } from "./useAnchoredOverlay.js";

const edge = 8;
const gap = 8;

function placeActions(source: HTMLElement, workspace: Element, popup: HTMLElement): void {
  const { clientWidth, clientHeight } = source.ownerDocument.documentElement;
  const canvas = workspace.getBoundingClientRect();
  const left = Math.max(0, canvas.left);
  const top = Math.max(0, canvas.top);
  const right = Math.min(clientWidth, canvas.right);
  const bottom = Math.min(clientHeight, canvas.bottom);
  const availableWidth = right - left - 2 * edge;
  const availableHeight = bottom - top - 2 * edge;
  const anchor = source.getBoundingClientRect();
  const visible = anchor.right > left && anchor.left < right && anchor.bottom > top && anchor.top < bottom;
  const hidden = !visible || availableWidth <= 0 || availableHeight <= 0;
  popup.toggleAttribute("inert", hidden);
  if (hidden) return;

  popup.style.setProperty("--annotation-actions-width", `${availableWidth}px`);
  popup.style.maxHeight = `${availableHeight}px`;
  const { width, height } = popup.getBoundingClientRect();
  const below = anchor.bottom + gap;
  const above = anchor.top - gap - height;
  const preferAbove = below + height > bottom - edge && anchor.top - top > bottom - anchor.bottom;
  popup.style.left = `${Math.max(left + edge, Math.min(anchor.left, right - width - edge))}px`;
  popup.style.top = `${Math.max(top + edge, Math.min(preferAbove ? above : below, bottom - height - edge))}px`;
}

export function AnnotationActionsPopover({ anchor, children }: {
  anchor: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const source = anchor.current;
    const popup = panel.current;
    const workspace = source?.closest(".workspace");
    if (!source || !popup || !workspace) return;
    // Open once so panning cannot raise this panel above an open menu.
    popup.showPopover();
    const place = () => placeActions(source, workspace, popup);
    const stopPlacement = observeOverlayPlacement(source, popup, place, { boundary: workspace });
    const motion = new MutationObserver(place);
    const styleChanges = { attributeFilter: ["style"] };
    motion.observe(source, styleChanges);
    const canvas = source.closest(".canvas-space");
    if (canvas) motion.observe(canvas, styleChanges);
    return () => {
      motion.disconnect();
      stopPlacement();
      if (popup.matches(":popover-open")) popup.hidePopover();
    };
  }, [anchor]);

  return <div ref={panel} className="annotation-object-actions" popover="manual" data-annotation-actions-popover="" data-canvas-overlay=""
    onPointerDown={event => { if (event.button === 0) event.stopPropagation(); }}>
    {children}
  </div>;
}
