import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Brand } from "./Brand.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { LinkedDiscussionOpeningContext, linkedDiscussionOpening } from "./linkedDiscussionOpening.js";
import "./startup-splash.css";

const feedbackDelayMs = 100;
const startupDataTimeoutMs = 15_000;
const StartupContext = createContext<(() => void) | null>(null);

export function StartupOpening({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState(true);
  const finish = useCallback(() => setPending(false), []);
  // The performance clock starts at document navigation, before bootstrap reads and lazy routes.
  const [linkedOpening, setLinkedOpening] = useState(() => linkedDiscussionOpening(location.search, 0));
  useEffect(() => {
    const startOpening = () => setLinkedOpening(linkedDiscussionOpening(location.search, performance.now()));
    window.addEventListener("popstate", startOpening);
    return () => window.removeEventListener("popstate", startOpening);
  }, []);
  useEffect(() => {
    if (!pending || !linkedOpening) return;
    const timer = setTimeout(finish, Math.max(0, linkedOpening.deadline - performance.now()));
    return () => clearTimeout(timer);
  }, [finish, linkedOpening, pending]);
  return <LinkedDiscussionOpeningContext value={linkedOpening}>
    <StartupContext value={pending ? finish : null}>
      <div className="startup-content" inert={pending}>{children}</div>
      <StartupSplash pending={pending} />
    </StartupContext>
  </LinkedDiscussionOpeningContext>;
}

export function useStartupOpening() {
  return useContext(StartupContext);
}

export function useStartupReady(ready: boolean) {
  const finish = useStartupOpening();
  useLayoutEffect(() => { if (ready) finish?.(); }, [finish, ready]);
}

export function scheduleStartupRelease(finish: () => void): () => void {
  const timer = setTimeout(finish, startupDataTimeoutMs);
  return () => clearTimeout(timer);
}

export function useStartupDataDeadline(waiting: boolean) {
  const finish = useStartupOpening();
  useEffect(() => {
    if (waiting && finish) return scheduleStartupRelease(finish);
  }, [finish, waiting]);
}

export function StartupReady() {
  useStartupReady(true);
  return null;
}

export function StartupSplash({ pending }: { pending: boolean }) {
  const { t } = useWorkbenchLanguage();
  const [shown, setShown] = useState(false);
  const [announce, setAnnounce] = useState(false);

  useEffect(() => {
    if (!pending) {
      setAnnounce(false);
      setShown(false);
      return;
    }
    const frame = requestAnimationFrame(() => setAnnounce(true));
    const timer = setTimeout(() => setShown(true), feedbackDelayMs);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [pending]);

  return <>
    {pending && <div className="helpra-visually-hidden" role="status" aria-live="polite" aria-atomic="true">
      {announce ? t("loadingShort") : null}
    </div>}
    <div className="startup-splash" hidden={!pending || !shown} aria-hidden="true">
      <div className="startup-splash-brand"><Brand /></div>
    </div>
  </>;
}
