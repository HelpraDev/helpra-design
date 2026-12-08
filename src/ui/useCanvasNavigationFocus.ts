import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { ApprovalOverrides } from "./approvals/approvalUtils.js";
import { navigationPageProgress, resolveCanvasNavigation, type CanvasNavigationIntent } from "./canvasNavigation.js";
import type { NavigationSelection } from "../contracts/context-navigation.types.js";
import type { useProject } from "./useProject.js";

type NavigationState = Pick<ReturnType<typeof useProject>,
  "topology" | "topologyStatus" | "selectedId" | "selectedCanvasId" | "allPages" |
  "cameraStore" | "selectArtboardSelection" | "setAllPages">;

function awaitsDefaultArtboard(state: NavigationState, target: NavigationSelection, intent: CanvasNavigationIntent) {
  if (state.topologyStatus !== "loading") return false;
  const progress = navigationPageProgress(state.topology, target, intent.pageId);
  return !progress || progress.loaded !== progress.total;
}

export function useCanvasNavigationFocus(
  state: NavigationState,
  onPageFocus: (artboardId: string | null, instant?: boolean) => void,
) {
  const pending = useRef<{
    intent: CanvasNavigationIntent;
    approvals: ApprovalOverrides;
    provisionalId: string;
  } | null>(null);
  const cancel = useCallback(() => { pending.current = null; }, []);
  useEffect(() => state.cameraStore.subscribe(cancel), [state.cameraStore, cancel]);

  useLayoutEffect(() => {
    const navigation = pending.current;
    if (!navigation) return;
    if (state.topologyStatus === "failed" || state.allPages || state.selectedId !== navigation.provisionalId ||
        state.selectedCanvasId !== navigation.intent.canvasId) {
      cancel();
      return;
    }
    const target = resolveCanvasNavigation(state.topology, navigation.intent, navigation.approvals);
    if (awaitsDefaultArtboard(state, target, navigation.intent)) return;
    cancel();
    state.selectArtboardSelection(target.artboardId, target.canvasId, target.pageId);
    onPageFocus(target.artboardId || null, true);
  }, [state.topologyStatus, state.topology, state.selectedCanvasId, state.selectedId, state.allPages,
    state.selectArtboardSelection, onPageFocus, cancel]);

  function navigate(intent: CanvasNavigationIntent, approvals: ApprovalOverrides) {
    const target = resolveCanvasNavigation(state.topology, intent, approvals);
    cancel();
    // Keep the available frame selectable while the rest of its page can still change the default.
    if (awaitsDefaultArtboard(state, target, intent)) pending.current = { intent, approvals, provisionalId: target.artboardId };
    state.setAllPages(false);
    state.selectArtboardSelection(target.artboardId, target.canvasId, target.pageId, { leavingAllPages: state.allPages });
    if (!pending.current) onPageFocus(target.artboardId || null, true);
  }

  return { navigate, cancel };
}
