import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { BoxSize } from './commentGeometry.js';
import { useCommentPopupDrag } from './useCommentPopupDrag.js';

interface PopupLocation { x: number; y: number }

interface Props {
  sessionKey: string | null;
  kind: 'draft' | 'drawing' | 'thread';
  title: string;
  width: number;
  portal: HTMLElement | null;
  threadId?: string;
  createdFromDraft?: boolean;
  poolMenu?: boolean;
  position(size: BoxSize): PopupLocation;
  children(retainPosition: () => void): ReactNode;
}

const popupClass = {
  draft: 'canvas-comment-composer comment-composer-panel',
  drawing: 'drawing-composer comment-composer-panel',
  thread: 'canvas-thread-popup',
};

function useBoxSize(ref: RefObject<HTMLElement | null>, measure: boolean, container: HTMLElement) {
  const [size, setSize] = useState<BoxSize>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !measure) return;
    const observer = new ResizeObserver(([entry]) => {
      const box = entry?.borderBoxSize[0];
      if (!box) return;
      setSize(previous => previous.width === box.inlineSize && previous.height === box.blockSize
        ? previous : { width: box.inlineSize, height: box.blockSize });
    });
    observer.observe(element, { box: 'border-box' });
    return () => observer.disconnect();
  }, [ref, measure, container]);
  return size;
}

export function CommentPopup({ sessionKey, kind, title, width, portal, threadId, createdFromDraft, poolMenu, position, children }: Props) {
  const element = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [frozen, setFrozen] = useState<{ key: string; origin: PopupLocation; drawing: boolean }>();
  const container = portal ?? document.body;
  const retained = frozen?.key === sessionKey ? frozen : undefined;
  const origin = retained?.origin;
  const size = useBoxSize(element, Boolean(sessionKey && kind !== 'drawing' && !origin), container);
  const drag = useCommentPopupDrag(element, content, container, sessionKey, kind === 'thread' ? retainPosition : undefined);

  useLayoutEffect(() => {
    if (frozen && frozen.key !== sessionKey) setFrozen(undefined);
  }, [frozen, sessionKey]);
  useLayoutEffect(() => {
    const popup = element.current;
    if (!threadId || !popup) return;
    popup.scrollTop = 0;
    popup.querySelector('textarea')?.focus({ preventScroll: true });
  }, [threadId, container]);

  function retainPosition() {
    if (!sessionKey || origin) return;
    const captured = drag.captureOrigin();
    if (captured) setFrozen({ key: sessionKey, origin: captured, drawing: kind === 'drawing' });
  }

  // The drawing draft originally sits against the toolbar. Once submitted, all
  // drafts keep the same viewport origin and drag offset through the thread handoff.
  const location = origin ?? (kind === 'drawing' ? undefined : position(size));
  return createPortal(
    <section ref={element}
      className={sessionKey ? 'comment-popup ' + popupClass[kind] : undefined}
      hidden={!sessionKey}
      aria-label={title}
      data-canvas-overlay=""
      data-comment-portal="true"
      data-comment-drawing={sessionKey && (kind === 'drawing' || retained?.drawing) ? '' : undefined}
      data-testid={kind === 'drawing' && sessionKey ? 'drawing-composer' : undefined}
      data-comment-position-retained={origin ? '' : undefined}
      data-comment-submitted={createdFromDraft ? '' : undefined}
      data-thread-id={threadId}
      data-comment-pool-menu={poolMenu ? '' : undefined}
      style={{
        width, left: location?.x, top: location?.y,
        bottom: origin && kind === 'drawing' ? 'auto' : undefined,
        transform: origin && kind === 'drawing' ? 'none' : undefined,
      }}
      {...drag.handlers}>
      <div className="comment-popup-content" ref={content}>{children(retainPosition)}</div>
    </section>,
    container,
  );
}
