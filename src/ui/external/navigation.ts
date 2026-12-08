import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { cleanExternalRoute, isExternalDocument, isExternalSettings } from "../../contracts/external-auth.js";
import { changeEditorScreen, disposeEditorRouteMotion, editorScreen } from "../editorRouteMotion.js";
import { publicSandbox } from "../publicSandbox.js";

const listeners = new Set<(url: URL) => void>();
let transition: ViewTransition | undefined;
let navigationVersion = 0;

function isEditorDocument(url: URL): boolean {
  return publicSandbox ? url.pathname === location.pathname : isExternalDocument(url.pathname);
}

function updateRoute(url: URL, updateHistory: () => void, animate = true) {
  const version = ++navigationVersion;
  transition?.skipTransition();
  const commit = () => {
    if (version !== navigationVersion) return;
    updateHistory();
    for (const listener of listeners) listener(url);
  };
  if (!animate || !document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches ||
      !(publicSandbox ? url.searchParams.has("settings") : isExternalSettings(url.pathname)) ||
      !document.querySelector(".account-content-scroll")) {
    const insideEditor = publicSandbox ? !url.searchParams.has("settings") : url.pathname === "/";
    const next = insideEditor ? editorScreen(url.searchParams, publicSandbox ? "canvas" : "home") : undefined;
    changeEditorScreen(next, commit, animate);
    return;
  }

  changeEditorScreen(undefined, () => {});
  const root = document.documentElement;
  root.setAttribute("data-account-transition", "");
  const current = document.startViewTransition(() => flushSync(commit));
  transition = current;
  void current.ready.catch(() => undefined); // A newer navigation may skip this transition.
  const complete = () => {
    if (transition !== current) return;
    root.removeAttribute("data-account-transition");
    transition = undefined;
  };
  void current.finished.then(complete, complete);
}

export function navigateEditor(href: string, replace = false): void {
  const target = cleanExternalRoute(new URL(href, location.href));
  if (target.origin !== location.origin || target.username || target.password || !isEditorDocument(target)) return;
  if (target.href === location.href) {
    if (transition) updateRoute(target, () => {}, false);
    return;
  }
  updateRoute(target, () => {
    if (replace) history.replaceState(null, "", target);
    else history.pushState(null, "", target);
  }, !replace);
}

export const navigateExternal = navigateEditor;

export function syncExternalRouteUrl(): void {
  const url = cleanExternalRoute(new URL(location.href));
  if (url.href !== location.href) history.replaceState(history.state, "", url);
}

export function watchEditorRoute(listener: (url: URL) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) disposeEditorRouteMotion();
  };
}

function followLink(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
      !(event.target instanceof Element)) return;
  const anchor = event.target.closest("a[href]");
  if (!(anchor instanceof HTMLAnchorElement) || anchor.target && anchor.target.toLowerCase() !== "_self" ||
      anchor.hasAttribute("download") || anchor.relList.contains("external")) return;
  if (publicSandbox && !anchor.getAttribute("href")?.startsWith("?")) return;
  const target = new URL(anchor.href);
  if (target.origin !== location.origin || target.username || target.password || !isEditorDocument(target)) return;
  // Let in-page anchors inside the workspace scroll and focus natively.
  if (![ "/invite", "/verify-email" ].includes(target.pathname) && target.hash &&
      target.pathname === location.pathname && target.search === location.search) return;
  event.preventDefault();
  navigateEditor(target.href);
}

export function useEditorRoute(): URL {
  const [route, setRoute] = useState(() => new URL(location.href));
  useLayoutEffect(() => {
    const pop = (event: PopStateEvent) => {
      syncExternalRouteUrl();
      updateRoute(new URL(location.href), () => {}, !event.hasUAVisualTransition);
    };
    const unsubscribe = watchEditorRoute(setRoute);
    document.addEventListener("click", followLink);
    window.addEventListener("popstate", pop);
    return () => {
      unsubscribe();
      document.removeEventListener("click", followLink);
      window.removeEventListener("popstate", pop);
    };
  }, []);
  return route;
}
