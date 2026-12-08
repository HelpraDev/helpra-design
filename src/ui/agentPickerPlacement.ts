import { observeOverlayPlacement } from './useAnchoredOverlay.js';

const VIEWPORT_MARGIN = 8;
const MAX_PICKER_HEIGHT = 460;

function pickerSize(popup: HTMLDivElement, popupHeight: number, zoom: number) {
  const boxHeight = Math.max(popupHeight, (popup.scrollHeight + popup.offsetHeight - popup.clientHeight) * zoom);
  const content = popup.querySelector<HTMLElement>('.agent-picker-rows, .agent-picker-details-text');
  const list = content?.parentElement;
  if (!list || !content) return { desired: boxHeight, minimum: popup.querySelector('.agent-picker-subview') ? boxHeight : 0 };

  // The rows retain their intrinsic height even if the positioned list is squeezed flat.
  const contentHeight = content.getBoundingClientRect().height;
  const rowHeight = content.matches('.agent-picker-rows')
    ? content.firstElementChild?.getBoundingClientRect().height ?? 0
    : Math.min(contentHeight, 56 * zoom);
  const chrome = boxHeight - list.getBoundingClientRect().height;
  return { desired: chrome + contentHeight, minimum: chrome + rowHeight };
}

export function observePickerPlacement(
  trigger: HTMLButtonElement, popup: HTMLDivElement, align: 'start' | 'end', gap: number, onBindingNeedsSpace: () => void,
) {
  let side: 'above' | 'below' = 'below';
  return observeOverlayPlacement(trigger, popup, () => {
    const anchor = trigger.getBoundingClientRect();
    const bounds = popup.getBoundingClientRect();
    const zoom = popup.currentCSSZoom || 1;
    const { clientWidth, clientHeight } = popup.ownerDocument.documentElement;
    const viewportBottom = clientHeight - VIEWPORT_MARGIN;
    const clampEdge = (edge: number) => Math.max(VIEWPORT_MARGIN, Math.min(edge, viewportBottom));
    const edge = { above: clampEdge(anchor.top - gap), below: clampEdge(anchor.bottom + gap) };
    const space = { above: edge.above - VIEWPORT_MARGIN, below: viewportBottom - edge.below };
    const opposite = side === 'above' ? 'below' : 'above';
    const { desired, minimum } = pickerSize(popup, bounds.height, zoom);
    const viewportLimit = Math.min(MAX_PICKER_HEIGHT * zoom, clientHeight - 2 * VIEWPORT_MARGIN);
    if (minimum > viewportLimit + 1 && popup.querySelector('.agent-picker-bind') && !popup.querySelector('.agent-picker-subview')) {
      onBindingNeedsSpace();
    }
    const height = Math.min(viewportLimit, desired);
    if (height > space[side] && space[opposite] > space[side]) side = opposite;

    const acrossAnchor = minimum > space[side] + 1;
    const maxHeight = acrossAnchor ? viewportLimit : Math.min(viewportLimit, space[side]);
    const left = align === 'end' ? anchor.right - bounds.width : anchor.left;
    popup.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(left, clientWidth - bounds.width - VIEWPORT_MARGIN)) / zoom}px`;
    popup.style.maxHeight = `${maxHeight / zoom}px`;
    // Keep the attached edge fixed during live height changes.
    popup.style.top = acrossAnchor ? `${VIEWPORT_MARGIN / zoom}px` : side === 'below' ? `${edge.below / zoom}px` : 'auto';
    popup.style.bottom = !acrossAnchor && side === 'above' ? `${(clientHeight - edge.above) / zoom}px` : 'auto';
  }, { content: () => popup.querySelectorAll(
    ':scope > *, .agent-picker-rows, .agent-picker-details-text, .agent-picker-status-text, .connection-picker-section > *, .agent-provider-panel > .motion-tab-content > *',
  ) });
}
