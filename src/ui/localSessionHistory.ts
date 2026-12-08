import { useEffect, useEffectEvent } from "react";
import { changeEditorScreen, disposeEditorRouteMotion, editorScreen } from "./editorRouteMotion.js";
import { localOrcaTabUrl, syncOrcaTabUrl } from "./orcaBrowserContext.js";

export function pushLocalRoute(query = "") {
  const target = localOrcaTabUrl(new URL(location.pathname + query, location.origin));
  if (target.href !== location.href) {
    history.pushState(null, "", target);
  }
}

export function openLocalRoute(query: string, commit: () => void): void {
  changeEditorScreen(editorScreen(new URLSearchParams(query)), () => {
    pushLocalRoute(query);
    commit();
  });
}

export function useLocalSessionHistory(enabled: boolean, restore: (query: URLSearchParams) => void) {
  const onRestore = useEffectEvent(restore);
  useEffect(() => {
    if (!enabled) return;
    const onPopState = (event: PopStateEvent) => {
      syncOrcaTabUrl();
      const query = new URLSearchParams(location.search);
      changeEditorScreen(editorScreen(query), () => onRestore(query), !event.hasUAVisualTransition);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      disposeEditorRouteMotion();
    };
  }, [enabled]);
}
