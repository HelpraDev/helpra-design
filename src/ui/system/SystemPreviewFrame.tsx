import { localized } from "../localizedCopy.js";
import { isScopedPreview } from "../../contracts/external-access.js";
import { useEffect, useLayoutEffect, useState } from "react";
import type { SystemBrowserPreview } from "../../contracts/system-browser.types.js";
import { Button } from "../primitives.js";
import { errorMessage } from "../api.js";
import type { SystemBrowserSource } from "./systemBrowser.types.js";
import { useSystemVisibility } from "./useSystemVisibility.js";

export function SystemPreviewFrame({
  source,
  preview,
  theme,
  cover = false,
}: {
  source: SystemBrowserSource;
  preview: SystemBrowserPreview;
  theme: "light" | "dark";
  cover?: boolean;
}) {
  const visibility = useSystemVisibility(false);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({ url: "", error: "", theme });
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const element = visibility.ref.current;
    if (!cover || !element) return;
    const update = () =>
      setScale(Math.min(1, element.clientWidth / preview.width));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [cover, preview.width, visibility.ref]);
  useEffect(() => {
    if (!visibility.visible) return;
    let cancelled = false;
    void source
      .preview(preview, theme)
      .then((url) => {
        if (!cancelled && !source.signal.aborted)
          setState({ url, error: "", theme });
      })
      .catch((error: unknown) => {
        if (!cancelled && !source.signal.aborted)
          setState({ url: "", error: errorMessage(error), theme });
      });
    return () => {
      cancelled = true;
    };
  }, [source, preview, theme, visibility.visible, attempt]);
  const current = state.theme === theme;
  return (
    <div
      ref={visibility.ref}
      className={`system-preview-viewport ${cover ? "system-cover" : "system-component-frame"}`}
      data-theme={theme}
      style={{
        minHeight: preview.height * scale,
        height: cover ? preview.height * scale : undefined,
      }}
      role="region"
      aria-label={`Превью ${preview.name}, ${theme === "light" ? localized("светлая") : localized("тёмная")} тема`}
      tabIndex={cover ? undefined : 0}
    >
      {current && state.url ? (
        <iframe
          aria-label={`${preview.name} — ${theme === "light" ? localized("светлая") : localized("тёмная")} тема`}
          src={state.url}
          width={preview.width}
          height={preview.height}
          loading="lazy"
          sandbox={isScopedPreview(state.url) ? "allow-scripts" : "allow-scripts allow-same-origin"}
          referrerPolicy="no-referrer"
          style={
            cover
              ? { transform: `scale(${scale})`, transformOrigin: "top left" }
              : undefined
          }
        />
      ) : current && state.error ? (
        <div className="system-preview-placeholder">
          <p className="system-inline-error">{state.error}</p>
          <Button
            variant="ghost"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {localized("Повторить превью")}</Button>
        </div>
      ) : (
        <div className="system-preview-placeholder">
          <span>{localized("Превью") + " "}{preview.name}</span>
        </div>
      )}
    </div>
  );
}
