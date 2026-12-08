import { installHelpraTooltips } from "@helpra/ui/primitives";
import { useEffect } from "react";

export function TooltipLayer() {
  useEffect(() => {
    const stopTooltips = installHelpraTooltips(document, { elevation: "tight", delay: 350 });
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const observer = new MutationObserver(([change]) => {
      const source = change?.target;
      if (!(source instanceof Element) || source.closest("[inert]")) return;
      // The package snapshots the label on entry. Replay that lifecycle without moving
      // the pointer so the package still owns rendering, placement and aria-describedby.
      if (source === document.activeElement && source.matches(":focus-visible")) {
        source.dispatchEvent(new FocusEvent("focusout"));
        source.dispatchEvent(new FocusEvent("focusin"));
        return;
      }
      if (!source.matches(":hover")) return;
      source.dispatchEvent(new PointerEvent("pointerout"));
      if (source.getAttribute("data-tooltip")?.trim()) source.dispatchEvent(new PointerEvent("pointerover"));
    });

    const observeLabel = (event: Event) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      const source = event.target.closest("[data-tooltip], [title]");
      observer.disconnect();
      if (source?.hasAttribute("data-tooltip")) observer.observe(source, { attributeFilter: ["data-tooltip"] });
    };
    document.addEventListener("focusin", observeLabel, options);
    document.addEventListener("pointerover", event => {
      if (event.pointerType !== "touch") observeLabel(event);
    }, options);

    return () => {
      listeners.abort();
      observer.disconnect();
      stopTooltips();
    };
  }, []);
  return null;
}
