import { createContext, useCallback, useContext, useState } from "react";

export type ReviewPanelView = "closed" | "review" | "history" | "trash";
export interface ReviewPanelPreference { workingCopyId: string; view: ReviewPanelView }
interface ReviewPanelState {
  preference?: ReviewPanelPreference;
  onChange: (preference: ReviewPanelPreference | undefined) => void;
}
export const ReviewPanelContext = createContext<ReviewPanelState | null>(null);

export function useReviewPanelView(workingCopyId: string) {
  const context = useContext(ReviewPanelContext);
  const [localView, setLocalView] = useState<ReviewPanelView>("closed");
  const onChange = context?.onChange;
  const setView = useCallback((view: ReviewPanelView) => {
    if (onChange) onChange(view === "closed" ? undefined : { workingCopyId, view });
    else setLocalView(view);
  }, [onChange, workingCopyId]);
  const preference = context?.preference;
  const sharedView = preference?.workingCopyId === workingCopyId ? preference.view : "closed";
  const view = context ? sharedView : localView;
  const [lastOpenView, setLastOpenView] = useState<Exclude<ReviewPanelView, "closed">>("review");
  if (view !== "closed" && view !== lastOpenView) setLastOpenView(view);
  return { view, displayedView: view === "closed" ? lastOpenView : view, setView };
}
