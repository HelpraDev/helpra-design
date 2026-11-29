import { useSyncExternalStore } from "react";
import { SmartGuidesOverlay } from "./SmartGuidesOverlay.js";
import type { SmartSnapResult } from "./smartGuides.js";

export function createDragGuides() {
  let snap: SmartSnapResult | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => snap,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(value: SmartSnapResult | null) {
      if (snap === value) return;
      snap = value;
      for (const listener of listeners) listener();
    },
  };
}

export function ArtboardDragGuides({ guides, zoom }: { guides: ReturnType<typeof createDragGuides>; zoom: number }) {
  const snap = useSyncExternalStore(guides.subscribe, guides.get);
  return snap && <SmartGuidesOverlay lines={snap.lines} gaps={snap.gaps} zoom={zoom} />;
}
