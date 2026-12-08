import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { reducedMotionQuery } from "./motion.js";
import { useCanvasStatusLayout } from "./canvasStatusLayout.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { useStartupOpening, useStartupReady } from "./StartupSplash.js";
import "./canvas-opening.css";

const feedbackDelayMs = 100;
const minimumFeedbackMs = 240;
const revealMs = 260;

type CanvasTarget = { id: string | null; pending: boolean; visible: boolean; startedAt?: number; deadlineReached: boolean; surface?: RefObject<HTMLElement | null> };
type OpeningPhase =
  | { phase: "waiting"; startedAt: number }
  | { phase: "loading"; shownAt: number }
  | { phase: "revealing"; showMark: boolean }
  | { phase: "complete" };
type Opening = { target: CanvasTarget; progress: OpeningPhase };

const OpeningContext = createContext<{
  opening: Opening | null;
  register: (target: CanvasTarget) => () => void;
} | null>(null);

export const CanvasOpeningDeadline = createContext<number | undefined>(undefined);

function listenForMotionPreference(update: () => void) {
  const preference = matchMedia(reducedMotionQuery);
  preference.addEventListener("change", update);
  return () => preference.removeEventListener("change", update);
}

export function CanvasOpening({ children }: { children: ReactNode }) {
  const [opening, setOpening] = useState<Opening | null>(null);
  const startup = useStartupOpening();
  const reducedMotion = useSyncExternalStore(listenForMotionPreference, () => matchMedia(reducedMotionQuery).matches);
  const { t } = useWorkbenchLanguage();
  const register = useCallback((target: CanvasTarget) => {
    const now = performance.now();
    setOpening(current => {
      // The startup splash already owns this opening, including the reveal.
      if (startup || target.deadlineReached) return { target, progress: { phase: "complete" } };
      // A fallback and the mounted workspace belong to the same opening.
      const continuesOpening = current && (current.target.id === target.id || current.target.id === null) &&
        !(target.pending && !current.target.pending);
      if (current?.progress.phase === "loading" || continuesOpening) {
        return { target, progress: current.progress };
      }
      return { target, progress: { phase: "waiting", startedAt: target.startedAt ?? now } };
    });
    return () => {
      // Fallback removal and workspace registration can happen in the same commit.
      queueMicrotask(() => setOpening(current => current?.target === target ? null : current));
    };
  }, [startup]);

  useLayoutEffect(() => {
    if (!opening) return;
    const { target, progress } = opening;
    const advance = (next: OpeningPhase) => setOpening(current => current === opening ? { target, progress: next } : current);
    const after = (at: number, next: () => OpeningPhase) => {
      const timer = setTimeout(() => advance(next()), Math.max(0, at - performance.now()));
      return () => clearTimeout(timer);
    };
    if (progress.phase === "complete") return;
    if (reducedMotion) {
      if (!target.pending) advance({ phase: "complete" });
      return;
    }
    if (progress.phase === "waiting") {
      if (target.pending) return after(progress.startedAt + feedbackDelayMs, () => ({ phase: "loading", shownAt: performance.now() }));
      advance({ phase: "revealing", showMark: false });
    } else if (progress.phase === "loading" && !target.pending) {
      return after(progress.shownAt + minimumFeedbackMs, () => ({ phase: "revealing", showMark: true }));
    } else if (progress.phase === "revealing") {
      return after(performance.now() + revealMs, () => ({ phase: "complete" }));
    }
  }, [opening, reducedMotion]);

  const progress = opening?.progress;
  const leaving = progress?.phase === "revealing";
  const showMark = !reducedMotion && opening?.target.visible && (progress?.phase === "loading" || leaving && progress.showMark);
  return <OpeningContext value={{ opening, register }}>
    {children}
    {showMark && <CanvasOpeningMark target={opening.target} leaving={leaving} label={t("openingCanvas")} />}
  </OpeningContext>;
}

function CanvasOpeningMark({ target, leaving, label }: { target: CanvasTarget; leaving: boolean; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const hidden = target.id === null || leaving;
  useCanvasStatusLayout(ref, target.surface);
  return <div ref={ref} className="canvas-opening-feedback" data-leaving={leaving ? "" : undefined}
    role={hidden ? undefined : "status"} aria-label={label} aria-hidden={hidden || undefined}>
    <div className="canvas-opening-mark" />
  </div>;
}

function useCanvasDeadlineReached(id: string | null): boolean {
  const deadline = useContext(CanvasOpeningDeadline);
  const initialTarget = useRef<{ id: string | null; deadline: number }>(undefined);
  if (deadline === undefined) initialTarget.current = undefined;
  else if (initialTarget.current?.deadline !== deadline) initialTarget.current = { id, deadline };
  else if (id !== initialTarget.current.id) initialTarget.current.id = null;
  const expiresAt = id !== null && initialTarget.current?.id === id ? deadline : undefined;
  const [elapsed, setElapsed] = useState<number>();
  useLayoutEffect(() => {
    if (expiresAt === undefined) return;
    const remaining = expiresAt - performance.now();
    if (remaining <= 0) {
      setElapsed(expiresAt);
      return;
    }
    const timer = setTimeout(() => setElapsed(expiresAt), remaining);
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return expiresAt !== undefined && elapsed === expiresAt;
}

export function useCanvasOpening(id: string | null, pending: boolean, visible: boolean,
  { startedAt, surface }: Pick<CanvasTarget, "startedAt" | "surface"> = {}) {
  const context = useContext(OpeningContext);
  const startup = useStartupOpening();
  const register = context?.register;
  const deadlineReached = useCanvasDeadlineReached(id);
  useLayoutEffect(() => register?.({ id, pending, visible, startedAt, deadlineReached, surface }),
    [register, id, pending, visible, startedAt, deadlineReached, surface]);
  useStartupReady(id !== null && visible && !pending);
  if (!context || startup || deadlineReached) return;
  if (pending || context.opening?.target.id !== id) return "waiting";
  const phase = context.opening.progress.phase;
  if (phase === "revealing") return "revealing";
  if (phase !== "complete") return "waiting";
}
