type HoveredPreview = { frame: HTMLIFrameElement; clear: () => void };
const hoveredByDocument = new WeakMap<Document, HoveredPreview>();

export function setPreviewHover(frame: HTMLIFrameElement | null, inside: boolean) {
  if (!frame) return;
  const document = frame.ownerDocument;
  const previous = hoveredByDocument.get(document);
  if (!inside) {
    if (previous?.frame === frame) previous.clear();
    return;
  }
  if (previous?.frame === frame) return;
  previous?.clear();

  // Some Chromium pointer transitions between origins only notify the receiving document.
  const onHostPointer = (event: PointerEvent) => {
    if (event.isTrusted && event.target !== frame) clear();
  };
  const clear = () => {
    frame.removeAttribute("data-preview-hovered");
    document.removeEventListener("pointermove", onHostPointer, true);
    document.removeEventListener("pointerdown", onHostPointer, true);
    hoveredByDocument.delete(document);
  };

  hoveredByDocument.set(document, { frame, clear });
  frame.setAttribute("data-preview-hovered", "");
  document.addEventListener("pointermove", onHostPointer, true);
  document.addEventListener("pointerdown", onHostPointer, true);
}
