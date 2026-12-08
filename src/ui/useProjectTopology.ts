import { useCallback, useRef, useState, type SetStateAction } from "react";
import type { ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import type { Topology } from "./models.js";

export const emptyTopology: Topology = { canvases: [], pages: [], artboards: [] };
export type TopologyStatus = "loading" | "ready" | "failed";

export function useProjectTopology(scope: symbol) {
  const [topology, renderTopology] = useState(emptyTopology);
  const [load, setLoad] = useState<{ scope: symbol; status: TopologyStatus }>();
  const setTopologyStatus = useCallback((status: TopologyStatus) => {
    setLoad(previous => previous?.scope === scope && previous.status === status ? previous : { scope, status });
  }, [scope]);
  const topologyStatus = load?.scope === scope ? load.status : "loading";
  const [pendingArtboard, setPendingArtboard] = useState<ArtboardTopologyPatch | null>(null);
  const confirmedTopology = useRef(emptyTopology);
  const setTopology = useCallback((update: SetStateAction<Topology>) => {
    // The next queued write can start before React renders the preceding receipt.
    const next = typeof update === "function" ? update(confirmedTopology.current) : update;
    confirmedTopology.current = next;
    renderTopology(next);
  }, []);
  return { topology, topologyStatus, setTopologyStatus, confirmedTopology, setTopology, pendingArtboard, setPendingArtboard };
}
