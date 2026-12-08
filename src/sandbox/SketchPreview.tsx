import { useState } from "react";
import { CommentDraftForm, commentComposerWidth, useCommentDraft, type CommentDraftInput } from "../ui/CommentDraftForm.js";
import { ContextMenuProvider } from "../ui/ContextMenu.js";
import { renderSchema, threadSchema } from "../ui/models.js";
import { Notice } from "../ui/primitives.js";
import { errorMessage } from "../ui/api.js";
import { useWorkbenchLanguage } from "../ui/workbenchI18n.js";
import type { SandboxClient } from "./SandboxClient.js";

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

export function SketchPreview({ client }: { client: SandboxClient }) {
  const { language, t } = useWorkbenchLanguage();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const { projectId, workingCopyId } = client.copy;
  const draft = useCommentDraft(client, workingCopyId, { enabled: false });
  const prompt = language === "ru"
    ? "Собери этот обзор аналитики с токенами Helpra DS"
    : "Build this analytics overview using Helpra DS tokens";

  async function create({ body, attachmentIds }: CommentDraftInput) {
    try {
      const artboardId = 'sketch';
      const { renderId, theme, scenario, viewport, contentRevision } = await client.operation('design_render', { workingCopyId, artboardId }, renderSchema);
      const thread = await client.operation('design_create_comment', {
        workingCopyId, target: { projectId, artboardId, kind: 'region', rect: { x: 0, y: 0, ...viewport } },
        observed: { renderId, theme, scenario, viewport, contentRevision, scroll: { x: 0, y: 0 } }, body, attachmentIds,
      }, threadSchema);
      return { thread, acknowledge: () => {
        setError("");
        setSaved(true);
        draft.setBody("");
        draft.media.reset();
      } };
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }
  return (
    <main className="sandbox-sketch" data-theme="light">
      <svg viewBox="0 0 602 351" className="sandbox-sketch-strokes" aria-hidden="true">
        {sketchPaths.map(path => <path key={path} d={path} />)}
      </svg>
      <ContextMenuProvider>
        <section className="comment-composer-panel" style={{ width: commentComposerWidth }}>
          <header className="canvas-comment-heading"><h2>{t("drawingCommentTitle")}</h2></header>
          <CommentDraftForm draft={draft} label={t("drawingCommentAria")} placeholder={prompt} blocked={false}
            autoFocus={false} alwaysShowOptions create={create}
            notice={error ? <Notice error>{error}</Notice> : saved && <Notice>{language === "ru" ? "Комментарий добавлен" : "Comment added"}</Notice>} />
        </section>
      </ContextMenuProvider>
    </main>
  );
}
