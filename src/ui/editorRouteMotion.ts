import { flushSync } from "react-dom";
import { reducedMotionQuery } from "./motion.js";
import "./editor-route-motion.css";

export function editorScreen(query: URLSearchParams, defaultScreen: "home" | "canvas" = "home"): "home" | "canvas" | "system" {
  if (query.get("view") === "home") return "home";
  if (query.has("systemId")) return "system";
  return query.has("workingCopyId") ? "canvas" : defaultScreen;
}

let transition: ViewTransition | undefined;
let navigationVersion = 0;
let cancelRouteFocus: (() => void) | undefined;

export function disposeEditorRouteMotion(): void {
  navigationVersion += 1;
  transition?.skipTransition();
  cancelRouteFocus?.();
}

function followRouteFocus(screen: ReturnType<typeof editorScreen>) {
  let listening = true;
  let focused: HTMLElement | undefined;
  let previousRoute: Element | undefined;
  let frame: number | undefined;
  const stop = () => {
    listening = false;
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(deadline);
    observer.disconnect();
    if (cancelRouteFocus === stop) cancelRouteFocus = undefined;
  };
  const handoff = () => {
    if (!listening) return;
    const route = document.querySelector(`[data-editor-screen="${screen}"]:not([inert])`);
    if (!route) {
      if (previousRoute) stop();
      return;
    }
    previousRoute = route;
    const target = Array.from(route?.querySelectorAll<HTMLElement>("[data-editor-route-focus]") ?? [])
      .find(element => element.getClientRects().length && !element.closest("[inert]"));
    if (!target || target === focused) return;
    const active = document.activeElement;
    if (!route?.contains(active) || active === focused) {
      target.focus({ preventScroll: true });
      if (document.activeElement !== target) {
        frame ??= requestAnimationFrame(() => {
          frame = undefined;
          handoff();
        });
        return;
      }
    }
    focused = target;
    if (target.dataset.editorRouteFocus !== "loading") stop();
  };
  const observer = new MutationObserver(handoff);
  const deadline = setTimeout(stop, 15_000);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
    attributeFilter: ["data-editor-screen", "hidden", "inert"] });
  queueMicrotask(handoff);
  return stop;
}

export function changeEditorScreen(next: ReturnType<typeof editorScreen> | undefined, commit: () => void, animate = true): void {
  const version = ++navigationVersion;
  transition?.skipTransition();
  cancelRouteFocus?.();
  const current = document.querySelector<HTMLElement>("[data-editor-screen]:not([inert])");
  if (!next || current?.dataset.editorScreen === next) {
    commit();
    return;
  }
  const focus = () => {
    if (version === navigationVersion) cancelRouteFocus = followRouteFocus(next);
  };
  if (!current || !animate || !document.startViewTransition || matchMedia(reducedMotionQuery).matches) {
    commit();
    focus();
    return;
  }

  const root = document.documentElement;
  root.setAttribute("data-editor-transition", "");
  const opening = document.startViewTransition(() => {
    if (version === navigationVersion) flushSync(commit);
  });
  transition = opening;
  void opening.ready.then(focus, focus);
  const finish = () => {
    if (transition !== opening) return;
    root.removeAttribute("data-editor-transition");
    transition = undefined;
  };
  void opening.finished.then(finish, finish);
}
