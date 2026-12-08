import { useEffect } from "react";
import { z } from "zod";
import { useStartupOpening } from "../ui/StartupSplash.js";
import { setUiTheme } from "../ui/uiTheme.js";
import { setLanguage } from "../ui/workbenchI18n.js";

const homeRendered = "helpra:sandbox-landing-home-rendered";
const homeStartupTimeoutMs = 12_000;
type HomeReadiness = "rendered" | "unavailable";
const homePreferences = "helpra:sandbox-landing-home-preferences";
const preferencesMessage = z.strictObject({
  type: z.literal(homePreferences),
  theme: z.enum(["dark", "light"]),
  locale: z.enum(["en", "ru"]),
});
type HomePreferences = Omit<z.infer<typeof preferencesMessage>, "type">;

export function createLandingHomeReadiness() {
  let frame: HTMLIFrameElement | null = null;
  const ready = new Promise<HomeReadiness>(resolve => {
    const timeout = window.setTimeout(() => finish("unavailable"), homeStartupTimeoutMs);

    function finish(result: HomeReadiness) {
      window.clearTimeout(timeout);
      window.removeEventListener("message", receive);
      resolve(result);
    }

    function receive(event: MessageEvent<unknown>) {
      if (frame && event.source === frame.contentWindow && event.origin === "null" && event.data === homeRendered) finish("rendered");
    }

    window.addEventListener("message", receive);
  });
  return {
    ready,
    ref: (element: HTMLIFrameElement | null) => { frame = element; },
    sendPreferences: (preferences: HomePreferences) => {
      frame?.contentWindow?.postMessage({ type: homePreferences, ...preferences }, "*");
    },
  };
}

export type LandingHomeReadiness = ReturnType<typeof createLandingHomeReadiness>;

export function listenForLandingHomePreferences(): void {
  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent) return;
    const preferences = preferencesMessage.safeParse(event.data);
    if (!preferences.success) return;
    setUiTheme(preferences.data.theme);
    setLanguage(preferences.data.locale);
  });
}

export function useReportLandingHomeReady() {
  const pending = useStartupOpening();
  useEffect(() => {
    // The same static demo runs inside an opaque frame on the canvas and on a standalone page.
    if (!pending && window.parent !== window) window.parent.postMessage(homeRendered, "*");
  }, [pending]);
}
