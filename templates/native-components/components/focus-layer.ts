import { useLayoutEffect, useRef, type RefObject } from "react";

interface FocusStack {
  layers: { root: HTMLElement; previousFocus: Element | null }[];
  rootOpener: Element | null;
  previousOverflow: string;
}

interface OpeningFocus {
  target: Element | null;
  previouslyOpen: HTMLElement[];
}

const stacks = new WeakMap<Document, FocusStack>();
const selector = 'button, input, select, textarea, a[href], summary, [contenteditable]:not([contenteditable="false"]), [tabindex]';

function tabOrder(element: HTMLElement): number {
  return element.tabIndex > 0 ? element.tabIndex : Infinity;
}

function isVisible(element: HTMLElement): boolean {
  return !element.closest("[inert], [hidden], [aria-hidden=true]") &&
    element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
}

function tabbableTargets(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(element => {
    const editingHost = element.isContentEditable && !element.parentElement?.isContentEditable && !element.getAttribute("tabindex");
    return (element.tabIndex >= 0 || editingHost) && !element.matches(":disabled") && isVisible(element);
  });
}

function tabTarget(root: HTMLElement, active: Element | null, backwards = false): HTMLElement {
  const targets = tabbableTargets(root);
  // A focused element outside the tab cycle still has a position in the document.
  const useDomOrder = active && root.contains(active) && !targets.some(target => target === active);
  if (!useDomOrder) targets.sort((a, b) => tabOrder(a) - tabOrder(b));
  if (backwards) targets.reverse();
  let next: HTMLElement | undefined;
  if (useDomOrder) {
    const direction = backwards ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    next = targets.find(target => (active.compareDocumentPosition(target) & direction) !== 0);
  } else {
    const index = targets.findIndex(target => target === active);
    next = targets[index + 1];
  }
  return next ?? targets[0] ?? root;
}

function ensureFocus(root: HTMLElement) {
  const active = root.ownerDocument.activeElement;
  if (active instanceof HTMLElement && root.contains(active) && isVisible(active)) return;
  tabTarget(root, null).focus();
}

function captureOpeningFocus(doc: Document): OpeningFocus {
  return { target: doc.activeElement, previouslyOpen: stacks.get(doc)?.layers.map(layer => layer.root) ?? [] };
}

function openerOutsideNewLayers(target: Element | null, root: HTMLElement, previouslyOpen: readonly HTMLElement[]) {
  if (!target?.isConnected || target.ownerDocument !== root.ownerDocument || root.contains(target)) return null;
  const layers = stacks.get(root.ownerDocument)?.layers;
  return layers?.some(layer => layer.root.contains(target) && !previouslyOpen.includes(layer.root)) ? null : target;
}

/** Share keyboard ownership between dialogs and drawers in the same preview document. */
export function useFocusLayer(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  dismiss?: () => void,
  opener?: RefObject<HTMLElement | null>
) {
  const dismissRef = useRef(dismiss);
  useLayoutEffect(() => { dismissRef.current = dismiss; }, [dismiss]);

  // Read before React applies autoFocus. Only a committed render retains its opener.
  const committedOpening = useRef<OpeningFocus | null>(null);
  const opening = open && typeof document !== "undefined"
    ? committedOpening.current ?? captureOpeningFocus(ref.current?.ownerDocument ?? document)
    : null;
  useLayoutEffect(() => { committedOpening.current = opening; }, [opening]);

  // Suspense disconnects layout effects while the dialog is hidden.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!opening || !root) return;
    const doc = root.ownerDocument;
    const openingTarget = opener?.current ?? openerOutsideNewLayers(opening.target, root, opening.previouslyOpen);
    const stack: FocusStack = stacks.get(doc) ?? {
      layers: [],
      rootOpener: openingTarget ?? doc.activeElement,
      previousOverflow: doc.body.style.overflow
    };
    stacks.set(doc, stack);
    doc.body.style.overflow = "hidden";

    // Child effects may register a nested dialog before its parent.
    const childIndex = stack.layers.findIndex(layer => root.contains(layer.root));
    const previousFocus = openingTarget ?? (childIndex < 0
      ? doc.activeElement
      : stack.layers[childIndex]?.previousFocus ?? stack.rootOpener);
    const layer = { root, previousFocus };
    stack.layers.splice(childIndex < 0 ? stack.layers.length : childIndex, 0, layer);
    const isTop = () => stack.layers.at(-1) === layer;
    if (isTop()) ensureFocus(root);

    const containFocus = (event: FocusEvent) => {
      if (isTop() && event.target instanceof Node && !root.contains(event.target)) ensureFocus(root);
    };

    const handleKey = (event: KeyboardEvent) => {
      if (!isTop() || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dismissRef.current?.();
        return;
      }
      if (event.key !== "Tab") return;
      event.preventDefault();
      tabTarget(root, doc.activeElement, event.shiftKey).focus();
    };

    doc.addEventListener("focusin", containFocus);
    doc.addEventListener("keydown", handleKey);
    return () => {
      const wasTop = isTop();
      doc.removeEventListener("focusin", containFocus);
      doc.removeEventListener("keydown", handleKey);
      stack.layers.splice(stack.layers.indexOf(layer), 1);
      const next = stack.layers.at(-1)?.root;
      if (!next) {
        doc.body.style.overflow = stack.previousOverflow;
        stacks.delete(doc);
        const target = previousFocus instanceof HTMLElement && previousFocus.isConnected ? previousFocus : stack.rootOpener;
        if (target instanceof HTMLElement && target.isConnected) target.focus();
        return;
      }
      if (!wasTop) return;
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected && next.contains(previousFocus)) {
        previousFocus.focus();
      } else {
        ensureFocus(next);
      }
    };
  }, [ref, opening, opener]);
}
