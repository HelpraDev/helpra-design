import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useStartupDataDeadline, useStartupOpening } from "../StartupSplash.js";

const PendingReadContext = createContext<(() => () => void) | null>(null);

export function SettingsStartup({ children }: { children: ReactNode }) {
  const finish = useStartupOpening();
  useStartupDataDeadline(true);
  const mounted = useRef(false);
  const [pendingReads] = useState(() => new Set<symbol>());
  const revealIfReady = useCallback(() => {
    if (mounted.current && !pendingReads.size) finish?.();
  }, [finish, pendingReads]);
  const trackRead = useCallback(() => {
    const read = Symbol();
    pendingReads.add(read);
    return () => {
      pendingReads.delete(read);
      // A completed list can mount a detail with its own read in the same commit.
      queueMicrotask(revealIfReady);
    };
  }, [pendingReads, revealIfReady]);

  useLayoutEffect(() => {
    mounted.current = true;
    revealIfReady();
    return () => { mounted.current = false; };
  }, [revealIfReady]);

  return <PendingReadContext value={finish ? trackRead : null}>{children}</PendingReadContext>;
}

export function useSettingsStartupRead(loading: boolean) {
  const trackRead = useContext(PendingReadContext);
  useLayoutEffect(() => { if (loading) return trackRead?.(); }, [loading, trackRead]);
}
