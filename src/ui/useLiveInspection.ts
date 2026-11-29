import { useCallback, useMemo, useState } from "react";
import type { ComputedNodeStyles, SpacingMeasurement } from "../contracts/render.js";
import type { TreeStatus } from "./lazyTreeSession.js";

export interface LiveStyles {
  renderId: string;
  domId: string;
  status: "loading" | "exact" | "missing" | "stale" | "unavailable";
  styles?: ComputedNodeStyles;
}
export interface LiveSpacing {
  renderId: string;
  artboardId: string;
  measurement: SpacingMeasurement;
  /** Preview scroll observed with the measurement, in logical CSS pixels. */
  scroll: { x: number; y: number };
}
export interface LiveTree extends TreeStatus {
  renderId: string;
  settled: boolean;
  complete: boolean;
}
export interface LiveState {
  tree: LiveTree | null;
  styles: LiveStyles | null;
  spacing: LiveSpacing | null;
  hoverDomId: string | null;
}
/** Each write names its render, so a released frame cannot clear the active frame's state. */
export interface LiveSink {
  tree(renderId: string, status: TreeStatus, flags?: { settled: boolean; complete: boolean }): void;
  styles(renderId: string, value: LiveStyles | null): void;
  spacing(renderId: string, value: LiveSpacing | null): void;
}

const empty: LiveState = { tree: null, styles: null, spacing: null, hoverDomId: null };

/** Inspector data reported by the active live frame for its selected DOM handle. */
export function useLiveInspection() {
  const [state, setState] = useState<LiveState>(empty);
  const sink = useMemo<LiveSink>(() => ({
    tree: (
      renderId,
      status,
      flags = { settled: status.delivery !== "negotiating", complete: status.delivery === "lazy" && !status.truncated },
    ) =>
      setState((previous) => {
        const current = previous.tree;
        return current?.renderId === renderId && current.delivery === status.delivery &&
          current.generation === status.generation && current.truncated === status.truncated &&
          current.settled === flags.settled && current.complete === flags.complete
          ? previous
          : { ...previous, tree: { renderId, ...status, ...flags } };
      }),
    styles: (renderId, value) =>
      setState((previous) =>
        value ? { ...previous, styles: value }
          : previous.styles?.renderId === renderId ? { ...previous, styles: null } : previous),
    spacing: (renderId, value) =>
      setState((previous) =>
        value ? { ...previous, spacing: value }
          : previous.spacing?.renderId === renderId ? { ...previous, spacing: null } : previous),
  }), []);
  const hover = useCallback((domId: string | null) => {
    setState((previous) => (previous.hoverDomId === domId ? previous : { ...previous, hoverDomId: domId }));
  }, []);
  return { state, sink, hover };
}
export type LiveInspection = ReturnType<typeof useLiveInspection>;
