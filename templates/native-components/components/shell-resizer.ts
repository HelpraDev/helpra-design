import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState
} from "react";

export type PanelResizeOrientation = "horizontal" | "vertical";
export type PanelResizeGrowthDirection = -1 | 1;

export interface PanelResizerOptions {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly defaultSize: number;
  readonly fallbackMaxSize: number;
  readonly growthDirection?: PanelResizeGrowthDirection;
  readonly maxSizeForContainer: (containerSize: number) => number;
  readonly minSize: number;
  readonly onResizeEnd?: ((size: number) => void) | undefined;
  readonly orientation: PanelResizeOrientation;
  readonly step?: number;
}

export interface HorizontalResizerOptions extends Omit<PanelResizerOptions, "growthDirection" | "orientation"> {
  readonly moveRightDelta?: PanelResizeGrowthDirection;
}

interface ResizeState {
  readonly pointerId: number;
  readonly startCoordinate: number;
  readonly startSize: number;
  readonly target: HTMLDivElement;
}

const defaultKeyboardStep = 24;

export function usePanelResizer({
  containerRef,
  defaultSize,
  fallbackMaxSize,
  growthDirection = 1,
  maxSizeForContainer,
  minSize,
  onResizeEnd,
  orientation,
  step = defaultKeyboardStep
}: PanelResizerOptions) {
  const resizeStateRef = useRef<ResizeState | null>(null);
  const sizeRef = useRef(defaultSize);
  const maxSizeRef = useRef(Math.max(minSize, fallbackMaxSize));
  const [containerSize, setContainerSize] = useState(0);
  const [size, setSize] = useState(defaultSize);
  const [maxSize, setMaxSize] = useState(maxSizeRef.current);
  const [isResizing, setIsResizing] = useState(false);

  const clampSize = useCallback(
    (nextSize: number, nextMaxSize: number) => {
      return Math.min(Math.max(Math.round(nextSize), minSize), Math.max(minSize, nextMaxSize));
    },
    [minSize]
  );

  const commitSize = useCallback(
    (nextSize: number, nextMaxSize: number) => {
      const clampedSize = clampSize(nextSize, nextMaxSize);
      sizeRef.current = clampedSize;
      setSize(clampedSize);
    },
    [clampSize]
  );

  const currentMaxSize = useCallback(() => {
    const container = containerRef.current;
    const measuredSize = container === null ? 0 : containerSizeFor(container, orientation);

    if (measuredSize <= 0) {
      return Math.max(minSize, fallbackMaxSize);
    }

    return Math.max(minSize, maxSizeForContainer(measuredSize));
  }, [containerRef, fallbackMaxSize, maxSizeForContainer, minSize, orientation]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") {
      return undefined;
    }

    function applyContainerSize(nextContainerSize: number): void {
      const nextMaxSize = Math.max(minSize, maxSizeForContainer(nextContainerSize));
      maxSizeRef.current = nextMaxSize;
      setContainerSize(nextContainerSize);
      setMaxSize(nextMaxSize);
      setSize((currentSize) => {
        const nextSize = clampSize(currentSize, nextMaxSize);
        sizeRef.current = nextSize;
        return nextSize;
      });
    }

    applyContainerSize(containerSizeFor(container, orientation));

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        applyContainerSize(contentRectSizeFor(entry.contentRect, orientation));
      }
    });

    observer.observe(container);
    return () => observer.disconnect();
  }, [clampSize, containerRef, maxSizeForContainer, minSize, orientation]);

  const finishResizeForPointer = useCallback((pointerId: number, releaseCapture: boolean) => {
    const resizeState = resizeStateRef.current;
    if (!resizeState || resizeState.pointerId !== pointerId) {
      return;
    }

    resizeStateRef.current = null;
    if (
      releaseCapture &&
      resizeState.target.isConnected &&
      resizeState.target.hasPointerCapture(pointerId)
    ) {
      resizeState.target.releasePointerCapture(pointerId);
    }
    setIsResizing(false);
    onResizeEnd?.(sizeRef.current);
  }, [onResizeEnd]);

  const finishResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      finishResizeForPointer(event.pointerId, event.type !== "lostpointercapture");
    },
    [finishResizeForPointer]
  );

  useEffect(() => {
    if (!isResizing || typeof document === "undefined") {
      return undefined;
    }

    const finishDetachedCapture = (event: globalThis.PointerEvent) => {
      const resizeState = resizeStateRef.current;
      if (resizeState?.pointerId === event.pointerId && !resizeState.target.isConnected) {
        finishResizeForPointer(event.pointerId, false);
      }
    };

    document.addEventListener("lostpointercapture", finishDetachedCapture);
    return () => document.removeEventListener("lostpointercapture", finishDetachedCapture);
  }, [finishResizeForPointer, isResizing]);

  useEffect(
    () => () => {
      const resizeState = resizeStateRef.current;
      resizeStateRef.current = null;
      if (
        resizeState?.target.isConnected &&
        resizeState.target.hasPointerCapture(resizeState.pointerId)
      ) {
        resizeState.target.releasePointerCapture(resizeState.pointerId);
      }
    },
    []
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const activeResize = resizeStateRef.current;
      if (activeResize !== null && !activeResize.target.isConnected) {
        finishResizeForPointer(activeResize.pointerId, false);
      }

      if (event.button !== 0 || !event.isPrimary || resizeStateRef.current !== null) {
        return;
      }

      event.preventDefault();
      const nextMaxSize = currentMaxSize();
      maxSizeRef.current = nextMaxSize;
      event.currentTarget.setPointerCapture(event.pointerId);
      resizeStateRef.current = {
        pointerId: event.pointerId,
        startCoordinate: pointerCoordinateFor(event, orientation),
        startSize: sizeRef.current,
        target: event.currentTarget
      };
      setMaxSize(nextMaxSize);
      setIsResizing(true);
    },
    [currentMaxSize, finishResizeForPointer, orientation]
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId) {
        return;
      }

      event.preventDefault();
      const pointerDelta =
        (pointerCoordinateFor(event, orientation) - resizeState.startCoordinate) * growthDirection;
      commitSize(resizeState.startSize + pointerDelta, maxSizeRef.current);
    },
    [commitSize, growthDirection, orientation]
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const resizeState = resizeStateRef.current;
      if (event.key === "Escape" && resizeState) {
        event.preventDefault();
        commitSize(resizeState.startSize, maxSizeRef.current);
        finishResizeForPointer(resizeState.pointerId, true);
        return;
      }

      const nextMaxSize = currentMaxSize();
      maxSizeRef.current = nextMaxSize;
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        setMaxSize(nextMaxSize);
        commitSize(event.key === "Home" ? minSize : nextMaxSize, nextMaxSize);
        onResizeEnd?.(sizeRef.current);
        return;
      }

      const keyboardDirection = keyboardDirectionFor(event.key, orientation);
      if (keyboardDirection === null) {
        return;
      }

      event.preventDefault();
      setMaxSize(nextMaxSize);
      commitSize(sizeRef.current + keyboardDirection * growthDirection * step, nextMaxSize);
      onResizeEnd?.(sizeRef.current);
    },
    [commitSize, currentMaxSize, finishResizeForPointer, growthDirection, minSize, onResizeEnd, orientation, step]
  );

  return {
    containerSize,
    isResizing,
    maxSize,
    minSize,
    separatorProps: {
      onDoubleClick: () => {
        const maximum = currentMaxSize();
        setMaxSize(maximum);
        commitSize(defaultSize, maximum);
        onResizeEnd?.(sizeRef.current);
      },
      onKeyDown: handleKeyDown,
      onLostPointerCapture: finishResize,
      onPointerCancel: finishResize,
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: finishResize
    },
    size
  };
}

export function useHorizontalResizer({ moveRightDelta = 1, ...options }: HorizontalResizerOptions) {
  const result = usePanelResizer({
    ...options,
    growthDirection: moveRightDelta,
    orientation: "vertical"
  });

  return { ...result, containerWidth: result.containerSize };
}

export function useShellSidebarResize(options: HorizontalResizerOptions) {
  return useHorizontalResizer(options);
}

function containerSizeFor(container: HTMLElement, orientation: PanelResizeOrientation): number {
  return orientation === "vertical" ? container.clientWidth : container.clientHeight;
}

function contentRectSizeFor(rect: DOMRectReadOnly, orientation: PanelResizeOrientation): number {
  return orientation === "vertical" ? rect.width : rect.height;
}

function keyboardDirectionFor(key: string, orientation: PanelResizeOrientation): -1 | 1 | null {
  if (orientation === "vertical") {
    return key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : null;
  }

  return key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : null;
}

function pointerCoordinateFor(
  event: ReactPointerEvent<HTMLDivElement>,
  orientation: PanelResizeOrientation
): number {
  return orientation === "vertical" ? event.clientX : event.clientY;
}
