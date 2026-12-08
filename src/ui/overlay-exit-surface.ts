type ScrollOffset = Pick<Element, 'scrollTop' | 'scrollLeft'>;
export type OverlayScroll = WeakMap<Element, ScrollOffset>;

const privateContent = '[data-private], input[type="password"], [autocomplete*="password" i], [autocomplete~="one-time-code" i]';
const detachedAttributes = [
  'id', 'name', 'form', 'for', 'list', 'tabindex', 'autofocus', 'autocomplete',
  'formaction', 'formenctype', 'formmethod', 'formnovalidate', 'formtarget', 'action', 'popover',
  'data-modal-id', 'data-modal-owner', 'data-modal-portal', 'data-helpra-floating-menu',
];

export function rememberOverlayScroll(element: Element, positions: OverlayScroll) {
  const { scrollTop, scrollLeft } = element;
  if (scrollTop || scrollLeft) positions.set(element, { scrollTop, scrollLeft });
  else positions.delete(element);
}

export function snapshotOverlayScroll(surface: HTMLElement, positions: OverlayScroll) {
  rememberOverlayScroll(surface, positions);
  for (const child of surface.querySelectorAll('*')) rememberOverlayScroll(child, positions);
}

function redactPrivateContent(element: Element) {
  const field = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
  const mask = (field ? element.value : element.textContent?.trim()) ? '••••••••' : '';
  for (const attribute of element.getAttributeNames()) {
    if (attribute !== 'class') element.removeAttribute(attribute);
  }
  element.textContent = field ? '' : mask;
  if (field) {
    if (element instanceof HTMLInputElement) element.type = 'text';
    element.value = mask;
    element.readOnly = true;
  }
}

function sanitizeExitCopy(copy: HTMLElement, elements: Element[], maskFields: boolean) {
  for (const element of elements) {
    if (element !== copy && !copy.contains(element)) continue;
    if (element.matches('iframe, object, embed, audio, video, script, input[type="hidden"], input[type="file"]')) {
      element.remove();
      continue;
    }
    if (element.matches(privateContent) || maskFields && element.matches('input, textarea, select')) {
      redactPrivateContent(element);
    }
    if (maskFields && element.matches('button, input, textarea, select')) element.setAttribute('disabled', '');
    if (element.matches('.helpra-context-menu__item[aria-checked="true"]')) element.setAttribute('data-exit-checked', '');
    if (element.getAttribute('aria-selected') === 'true') element.setAttribute('data-exit-selected', 'true');
    if (element === copy || element.hasAttribute('data-modal-id')) element.removeAttribute('role');
    for (const attribute of element.getAttributeNames()) {
      if (attribute.startsWith('aria-')) element.removeAttribute(attribute);
    }
    for (const attribute of detachedAttributes) element.removeAttribute(attribute);
  }
}

export function createVisualCopy(surface: HTMLElement, maskFields = false) {
  const copy = surface.cloneNode(true);
  if (!(copy instanceof HTMLElement)) throw new Error('Expected an HTML overlay');
  const copies = [copy, ...copy.querySelectorAll('*')];
  sanitizeExitCopy(copy, copies, maskFields);
  copy.inert = true;
  copy.setAttribute('aria-hidden', 'true');
  return { copy, copies };
}

function pinPopup(copy: HTMLElement, rect: DOMRectReadOnly) {
  for (const [key, value] of Object.entries({
    position: 'fixed', 'position-anchor': 'none', 'position-area': 'none', inset: 'auto', margin: '0',
    left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    'box-sizing': 'border-box', 'min-width': '0', 'max-width': 'none', 'min-height': '0', 'max-height': 'none',
  })) copy.style.setProperty(key, value, 'important');
}

export function connectClosingSurface(surface: HTMLElement, positions: OverlayScroll, host: HTMLElement,
  theme: string | null, popupRect?: DOMRectReadOnly): HTMLElement {
  const originals = [surface, ...surface.querySelectorAll('*')];
  const { copy, copies } = createVisualCopy(surface);
  copy.dataset.overlayExit = '';
  if (popupRect) pinPopup(copy, popupRect);
  if (theme) copy.dataset.theme = theme;
  host.append(copy);
  copy.setAttribute('popover', 'manual');
  copy.showPopover();
  originals.forEach((original, index) => {
    const position = positions.get(original);
    const element = copies[index];
    if (position && element && copy.contains(element)) {
      element.scrollTo({ top: position.scrollTop, left: position.scrollLeft, behavior: 'instant' });
    }
  });
  return copy;
}
