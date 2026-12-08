import { Toast as UiToast, type ToastProps as UiToastProps } from "@helpra/ui/primitives";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useCanvasSurface } from './external/canvas-surface.js';
import { motion } from './motion.js';
import { useExitPresence } from './useExitPresence.js';
import './toaster.css';

const ToastTarget = createContext<HTMLDivElement | null | undefined>(undefined);

export function Toaster({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!target) return;
    const root = document.documentElement.style;
    const measure = () => root.setProperty('--toast-stack-height', `${target.offsetHeight}px`);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(target);
    return () => { observer.disconnect(); root.removeProperty('--toast-stack-height'); };
  }, [target]);

  return <ToastTarget value={target}>
    {children}
    <div className="toast-stack" ref={setTarget} />
  </ToastTarget>;
}

export function ToastPortal({ children }: { children: ReactNode }) {
  const target = useContext(ToastTarget);
  const { visible } = useCanvasSurface();
  if (!visible || target === null) return null;
  return target ? createPortal(children, target) : children;
}

type ToastProps = Omit<UiToastProps, "tone"> & {
  open?: boolean;
  tone?: 'error';
  layout?: 'row' | 'column';
};

export function Toast({
  open = true, tone, layout = 'row', elevation = 'overlay', className = '', role = tone ? 'alert' : 'status', children, ...props
}: ToastProps) {
  const present = useExitPresence(open, motion.base);
  const lastContent = useRef(children);
  useLayoutEffect(() => { if (open) lastContent.current = children; }, [open, children]);
  if (!present) return null;

  return <ToastPortal>
    <UiToast {...props} className={`toast-card ${className}`} role={role} tone={tone ? "danger" : "neutral"}
      variant="compact" elevation={elevation} data-layout={layout} data-exiting={!open || undefined} inert={!open || undefined}
      aria-hidden={!open || undefined}>{open ? children : lastContent.current}</UiToast>
  </ToastPortal>;
}
