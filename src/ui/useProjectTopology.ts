import { useCallback, useRef, useState, type SetStateAction } from "react";
import type { Topology } from "./models.js";

export const emptyTopology: Topology = { canvases: [], pages: [], artboards: [] };

export function useProjectTopology() {
  const [topology, renderTopology] = useState(emptyTopology);
  const confirmedTopology = useRef(emptyTopology);
  const setTopology = useCallback((update: SetStateAction<Topology>) => {
    // The next queued write can start before React renders the preceding receipt.
    const next = typeof update === "function" ? update(confirmedTopology.current) : update;
    confirmedTopology.current = next;
    renderTopology(next);
  }, []);
  return { topology, confirmedTopology, setTopology };
}
