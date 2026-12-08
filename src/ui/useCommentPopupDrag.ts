import { useCallback, useLayoutEffect, useRef, type HTMLAttributes, type PointerEvent, type RefObject } from 'react';
import { clampCommentPopupOffset, commentDragHandle, commentPopupOffset, commentPopupTop, drawingPopupViewport,
  originalPopupOffset, type PopupOffset, type PopupViewport } from './commentPopupDrag.js';
import { motion, reducedMotionQuery } from './motion.js';

interface DragGesture {
  pointerId: number;
  popup: HTMLElement;
  pointerX: number;
  pointerY: number;
  popupX: number;
  popupY: number;
  moved: boolean;
}

const dragThreshold = 4;
const draggingClass = 'comment-popup-dragging';
const pointerCapturedClass = 'comment-popup-pointer-captured';
const edgeResizeSpeed = 1.5; // Pixels per millisecond.

function measureDrawingViewport(popup: HTMLElement, viewport: PopupViewport, toolbar: HTMLElement | null) {
  const headerBottom = popup.ownerDocument.querySelector('.app-header')?.getBoundingClientRect().bottom ?? commentPopupTop;
  const tools = toolbar?.getBoundingClientRect();
  const toolbarTop = tools && tools.height > 0 && tools.top < viewport.height ? tools.top : undefined;
  const bounds = drawingPopupViewport(viewport, headerBottom, toolbarTop);
  popup.style.setProperty('--drawing-composer-bottom', `${viewport.height - bounds.bottom}px`);
  popup.style.setProperty('--drawing-composer-max-height', `${Math.max(0, bounds.bottom - bounds.top)}px`);
  return bounds;
}

export function useCommentPopupDrag(
  elementRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
  container: HTMLElement,
  key: string | null,
  onDragStart?: () => void,
) {
  const position = useRef<ReturnType<typeof commentPopupOffset> | undefined>(undefined);
  const applied = useRef<{ element: HTMLElement; offset: PopupOffset } | undefined>(undefined);
  const gesture = useRef<DragGesture | null>(null);
  const suppressClick = useRef(false);
  const refresh = useRef<() => void>(undefined);
  const lastViewport = useRef<PopupViewport | undefined>(undefined);

  function baseRect(popup: HTMLElement) {
    const { x, y, width, height } = popup.getBoundingClientRect();
    const { dx, dy } = applied.current?.element === popup ? applied.current.offset : originalPopupOffset;
    return { x: x - dx, y: y - dy, width, height };
  }

  const applyOffset = useCallback((popup: HTMLElement, rect = baseRect(popup)) => {
    const view = popup.ownerDocument.defaultView;
    if (!view) return;
    const viewport = lastViewport.current ?? { width: view.innerWidth, height: view.innerHeight };
    const offset = clampCommentPopupOffset(position.current?.offset ?? originalPopupOffset, rect, viewport);
    applied.current = { element: popup, offset };
    popup.style.translate = offset.dx || offset.dy ? `${offset.dx}px ${offset.dy}px` : '';
  }, []);

  const endDrag = useCallback(() => {
    const drag = gesture.current;
    if (!drag) return;
    gesture.current = null;
    drag.popup.ownerDocument.documentElement.classList.remove(draggingClass, pointerCapturedClass);
    if (drag.popup.hasPointerCapture(drag.pointerId)) drag.popup.releasePointerCapture(drag.pointerId);
  }, []);

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (key !== position.current?.key) {
      position.current = key === null ? undefined : commentPopupOffset(position.current, key);
      if (element && applied.current?.element === element) {
        applied.current = undefined;
        element.style.removeProperty('translate');
      }
    } else {
      refresh.current?.();
    }
  });

  useLayoutEffect(() => {
    const element = elementRef.current;
    const content = contentRef.current;
    if (!element || !content || key === null) return;
    const view = element.ownerDocument.defaultView;
    if (!view) return;
    const reducedMotion = view.matchMedia(reducedMotionQuery);
    const drawing = element.hasAttribute('data-comment-drawing');
    const toolbar = drawing ? element.ownerDocument.querySelector<HTMLElement>('.editor-toolbar') : null;
    let targetHeight: number | undefined;
    let resize: Animation | undefined;
    const update = () => {
      const rect = baseRect(element);
      const viewportSize = { width: view.innerWidth, height: view.innerHeight };
      const viewport = drawing ? measureDrawingViewport(element, viewportSize, toolbar) : viewportSize;
      lastViewport.current = viewport;
      const maxHeight = Number.parseFloat(view.getComputedStyle(element).maxHeight);
      const height = Math.min(Number.isFinite(maxHeight) ? maxHeight : Infinity, content.getBoundingClientRect().height);
      if (height !== targetHeight) {
        // Read the content independently of the animated shell. Each change
        // starts from the current animated height, even during the handoff.
        const fromHeight = resize || targetHeight === undefined ? rect.height : targetHeight;
        targetHeight = height;
        resize?.cancel();
        resize = undefined;
        const offset = position.current?.offset ?? originalPopupOffset;
        const before = clampCommentPopupOffset(offset, { ...rect, height: fromHeight }, viewport);
        const after = clampCommentPopupOffset(offset, { ...rect, height }, viewport);
        const distance = Math.abs(before.dy - after.dy);
        if (distance > 1 && !reducedMotion.matches &&
          element.hasAttribute('data-comment-position-retained')) {
          resize = element.animate([{ height: `${fromHeight}px` }, { height: `${height}px` }],
            { duration: Math.max(motion.fast, Math.abs(height - fromHeight) / edgeResizeSpeed) });
          resize.currentTime = 0;
          resize.onfinish = () => {
            resize = undefined;
            applyOffset(element);
          };
        }
      }
      applyOffset(element);
    };
    refresh.current = update;
    // The observer measures new popups before paint without forcing layout during autofocus.
    const observer = new ResizeObserver(update);
    observer.observe(content);
    observer.observe(element);
    const toastLayout = toolbar ? new MutationObserver(update) : undefined;
    if (toolbar && toastLayout) {
      observer.observe(toolbar);
      // The toaster sets the offset on the root after measuring the stack.
      // Watch that write as well as the CSS :has() condition on its children.
      toastLayout.observe(element.ownerDocument.documentElement, { attributes: true, attributeFilter: ['style'] });
      const toasts = element.ownerDocument.querySelector('.toast-stack');
      if (toasts) toastLayout.observe(toasts, { childList: true });
    }
    const onResize = () => {
      resize?.cancel();
      resize = undefined;
      targetHeight = baseRect(element).height;
      update();
    };
    view.addEventListener('resize', onResize);
    view.addEventListener('blur', endDrag);
    return () => {
      endDrag();
      suppressClick.current = false;
      refresh.current = undefined;
      lastViewport.current = undefined;
      observer.disconnect();
      toastLayout?.disconnect();
      resize?.cancel();
      view.removeEventListener('resize', onResize);
      view.removeEventListener('blur', endDrag);
    };
  }, [elementRef, contentRef, container, key, applyOffset, endDrag]);

  function move(event: PointerEvent<HTMLElement>, drag: DragGesture) {
    const dx = event.clientX - drag.pointerX;
    const dy = event.clientY - drag.pointerY;
    if (!drag.moved && Math.hypot(dx, dy) < dragThreshold) return;
    const session = position.current;
    if (!session) return;
    const started = !drag.moved;
    drag.moved = true;
    suppressClick.current = true;
    const popup = event.currentTarget;
    popup.ownerDocument.documentElement.classList.add(draggingClass);
    const rect = baseRect(popup);
    session.offset = { dx: drag.popupX + dx - rect.x, dy: drag.popupY + dy - rect.y };
    applyOffset(popup, rect);
    session.offset = applied.current?.offset ?? session.offset;
    if (started) onDragStart?.();
  }

  const handlers: HTMLAttributes<HTMLElement> = {
    onPointerDown(event) {
      event.stopPropagation();
      if (gesture.current) return;
      suppressClick.current = false;
      if (!(event.target instanceof Element) || !event.isPrimary) return;
      const handle = commentDragHandle(event.target, event.button);
      if (!handle || !event.currentTarget.contains(handle)) return;
      const popup = event.currentTarget;
      const { x, y } = popup.getBoundingClientRect();
      // Preserve focus and capture on the shell that survives a header swap.
      event.preventDefault();
      popup.setPointerCapture(event.pointerId);
      gesture.current = { pointerId: event.pointerId, popup, pointerX: event.clientX, pointerY: event.clientY,
        popupX: x, popupY: y, moved: false };
      // The first move can jump into an iframe before the drag crosses its threshold.
      popup.ownerDocument.documentElement.classList.add(pointerCapturedClass);
    },
    onPointerMove(event) {
      const drag = gesture.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.stopPropagation();
      if (event.buttons & 1) move(event, drag);
      else endDrag();
    },
    onPointerUp(event) {
      const drag = gesture.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.stopPropagation();
      move(event, drag);
      endDrag();
    },
    onPointerCancel(event) {
      if (gesture.current?.pointerId !== event.pointerId) return;
      event.stopPropagation();
      endDrag();
    },
    onLostPointerCapture(event) {
      if (gesture.current?.pointerId === event.pointerId) endDrag();
    },
    onMouseDown(event) {
      if (gesture.current) event.stopPropagation();
    },
    onMouseUp(event) {
      if (suppressClick.current) event.stopPropagation();
    },
    onClickCapture(event) {
      if (!suppressClick.current || event.detail === 0) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  function captureOrigin() {
    const element = elementRef.current;
    if (!element) return;
    const { x, y } = element.getBoundingClientRect();
    const { dx, dy } = position.current?.offset ?? originalPopupOffset;
    return { x: x - dx, y: y - dy };
  }

  return { handlers, captureOrigin };
}
