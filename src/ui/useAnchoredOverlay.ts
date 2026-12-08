export function overlayPortal(source: Element, fallback: HTMLElement | null): HTMLElement {
  // Native modal dialogs make nodes outside their subtree inert, including
  // portaled controls. A popover inside the dialog can enter its top layer.
  return source.closest<HTMLDialogElement>("dialog:modal") ?? fallback ?? source.ownerDocument.body;
}

export function observeOverlayTheme(source: Element, popup: HTMLElement): () => void {
  const update = () => {
    popup.dataset.theme = source.closest("[data-theme]")?.getAttribute("data-theme") ?? "dark";
  };
  update();
  const Observer = source.ownerDocument.defaultView?.MutationObserver;
  if (!Observer) return () => {};
  const observer = new Observer(update);
  for (let ancestor: Element | null = source; ancestor; ancestor = ancestor.parentElement) {
    observer.observe(ancestor, { attributes: true, attributeFilter: ["data-theme"] });
  }
  return () => observer.disconnect();
}

export function observeOverlayPlacement(
  source: Element,
  popup: HTMLElement,
  place: () => void,
  { boundary, content }: { boundary?: Element; content?: () => Iterable<Element> } = {},
): () => void {
  const view = source.ownerDocument.defaultView;
  let frame: number | undefined;
  const update = () => {
    if (!content || !view) { place(); return; }
    frame ??= view.requestAnimationFrame(() => { frame = undefined; place(); });
  };
  place();
  const observer = new ResizeObserver(update);
  const observe = () => {
    observer.disconnect();
    observer.observe(source);
    observer.observe(popup);
    if (boundary) observer.observe(boundary);
    for (const node of content?.() ?? []) observer.observe(node);
  };
  observe();
  const mutation = content && new MutationObserver(() => { observe(); update(); });
  mutation?.observe(popup, { childList: true, subtree: true, characterData: true });
  const onScroll = (event: Event) => {
    if (!(event.target instanceof Node) || !popup.contains(event.target)) update();
  };
  view?.addEventListener("scroll", onScroll, true);
  view?.addEventListener("resize", update);
  return () => {
    if (frame !== undefined) view?.cancelAnimationFrame(frame);
    mutation?.disconnect();
    observer.disconnect();
    view?.removeEventListener("scroll", onScroll, true);
    view?.removeEventListener("resize", update);
  };
}
