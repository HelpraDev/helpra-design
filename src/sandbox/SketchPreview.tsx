import { useEffect, useState } from "react";
import { CommentTextarea } from "../ui/CommentTextarea.js";
import { Icon } from "../ui/primitives.js";
import { submitCommentOnEnter } from "../ui/submitCommentOnEnter.js";
import { setLanguage, useWorkbenchLanguage } from "../ui/workbenchI18n.js";

const sketchPaths = [
  "M18 19 Q281 13 579 21 L585 329 Q315 338 17 331 Z",
  "M20 71 Q296 65 580 73",
  "M45 45h.8 M65 44h.8 M85 45h.8",
  "M84 108 Q287 102 519 111 L520 248 Q311 255 86 250 Z",
  "M116 143 Q221 140 322 144",
  "M117 167 Q188 165 256 168",
  "M351 279 L428 277 L429 304 L351 305 Z",
  "M453 280 L529 278 L531 304 L452 306 Z",
];

export function SketchPreview() {
  const { language, t } = useWorkbenchLanguage();
  const [text, setText] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const receiveLanguage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== "sandbox-sketch-language") return;
      const value = event.data.language;
      if (value === "en" || value === "ru") setLanguage(value);
    };
    window.addEventListener("message", receiveLanguage);
    return () => window.removeEventListener("message", receiveLanguage);
  }, []);
  const prompt = language === "ru"
    ? "Собери этот обзор аналитики с токенами Helpra DS"
    : "Build this analytics overview using Helpra DS tokens";
  return (
    <main className="sandbox-sketch" data-theme="light">
      <svg viewBox="0 0 602 351" className="sandbox-sketch-strokes" aria-hidden="true">
        {sketchPaths.map(path => <path key={path} d={path} />)}
      </svg>
      <form className="sandbox-sketch-comment" onSubmit={event => {
        event.preventDefault();
        if (text.trim()) setSaved(true);
      }}>
        <h2><Icon name="pencil" size={20} />{t("drawingCommentTitle")}</h2>
        <CommentTextarea placeholder={prompt} value={text} maxLength={2000}
          aria-label={t("drawingCommentAria")} onKeyDown={submitCommentOnEnter}
          onChange={event => { setText(event.target.value); setSaved(false); }} />
        <div className="sandbox-sketch-actions">
          <span role="status">{saved ? (language === "ru" ? "Комментарий добавлен" : "Comment added") : ""}</span>
          <button type="submit" className="sandbox-sketch-add">{t("drawingAdd")}</button>
        </div>
      </form>
    </main>
  );
}
