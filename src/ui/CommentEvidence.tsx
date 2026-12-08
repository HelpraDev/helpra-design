import { Details, Button as UiButton } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { coverageSchema, diagnosticSchema } from "../contracts/common.js";
import { DesignClient, errorMessage } from "./api.js";
import { commentEvidenceWarning } from "./commentEvidenceCopy.js";
import { shortRevision } from "./models.js";
import { validationReportSchema } from "./validationModel.js";
import { validationStatusPresentation } from "./validation.constants.js";
import { Badge, Button, Dialog, Notice } from "./primitives.js";

const diffSchema = z.object({
  path: z.string(),
  beforeHash: z.string().nullable(),
  afterHash: z.string().nullable(),
  beforeContent: z.string().optional(),
  afterContent: z.string().optional(),
  contentUnavailable: z.enum(["binary", "too-large"]).optional(),
});
const evidenceSchema = z.object({
  projectId: z.string(),
  workingCopyId: z.string(),
  threadId: z.string(),
  threadVersion: z.number(),
  observedRevision: z.string(),
  addressedRevision: z.string().optional(),
  validation: validationReportSchema.optional(),
  diffStatus: z.enum(["available", "not-addressed", "unavailable"]),
  total: z.number(),
  diff: z.array(diffSchema),
  coverage: coverageSchema,
  warnings: z.array(diagnosticSchema),
  nextCursor: z.string().optional(),
});
type Evidence = z.infer<typeof evidenceSchema>;
type FileDiff = z.infer<typeof diffSchema>;

export function CommentEvidence({
  client,
  workingCopyId,
  threadId,
  threadVersion,
}: {
  client: DesignClient;
  workingCopyId: string;
  threadId: string;
  threadVersion: number;
}) {
  const generation = useRef(0);
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [file, setFile] = useState<FileDiff | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    generation.current += 1;
    const controller = new AbortController();
    setEvidence(null);
    setError("");
    setFile(null);
    setBusy(true);
    void client
      .operation(
        "design_get_comment_evidence",
        { workingCopyId, threadId, limit: 100 },
        evidenceSchema,
        controller.signal,
      )
      .then((result) => {
        if (controller.signal.aborted) return;
        if (
          result.workingCopyId !== workingCopyId ||
          result.threadId !== threadId ||
          result.threadVersion !== threadVersion
        ) {
          throw new Error(
            localized("Результат обсуждения изменился. Обновите обсуждение."),
          );
        }
        setEvidence(result);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [client, workingCopyId, threadId, threadVersion]);
  async function load(cursor?: string, path?: string) {
    const currentGeneration = generation.current;
    setBusy(true);
    setError("");
    try {
      const result = await client.operation(
        "design_get_comment_evidence",
        {
          workingCopyId,
          threadId,
          limit: 100,
          ...(cursor ? { cursor } : {}),
          ...(path ? { paths: [path] } : {}),
        },
        evidenceSchema,
      );
      if (currentGeneration !== generation.current) return;
      if (
        result.threadVersion !== threadVersion ||
        result.addressedRevision !== evidence?.addressedRevision
      )
        throw new Error(localized("Результат обсуждения изменился. Обновите обсуждение."));
      if (path)
        setFile(result.diff.find((entry) => entry.path === path) ?? null);
      else
        setEvidence((previous) => ({
          ...result,
          diff: [...(previous?.diff ?? []), ...result.diff],
        }));
    } catch (reason) {
      if (currentGeneration === generation.current)
        setError(errorMessage(reason));
    } finally {
      if (currentGeneration === generation.current) setBusy(false);
    }
  }
  return (
    <section className="review-evidence">
      <div className="section-heading">
        <span>{localized("Проверка и изменения")}</span>
        {busy && <span>{localized("Загрузка…")}</span>}
      </div>
      {evidence?.validation && (
        <>
          <div className="validation-checks">
            {evidence.validation.checks.map((check) => (
              <div key={check.name}>
                <div>
                  <strong>{check.name}</strong>
                  <Badge
                    tone={validationStatusPresentation[check.status].tone}
                  >
                    {validationStatusPresentation[check.status].label}
                  </Badge>
                </div>
                {check.diagnostics.map((item, index) => (
                  <p key={index}>{item.message}</p>
                ))}
              </div>
            ))}
          </div>
          <div className="validation-totals">
            <span>
              {localized("Найдено")}{" "}
              <strong>{evidence.validation.usageCoverage.found.length}</strong>
            </span>
            <span>
              {localized("Обновлено")}{" "}
              <strong>
                {evidence.validation.usageCoverage.updated.length}
              </strong>
            </span>
            <span>
              {localized("Визуально")}{" "}
              <strong>
                {evidence.validation.usageCoverage.visualChecked.length}
              </strong>
            </span>
            <span>
              {localized("Неизвестно")}{" "}
              <strong>
                {evidence.validation.usageCoverage.unknown.length}
              </strong>
            </span>
          </div>
          <Details summary={localized("Использования и покрытие")}>
            {Object.entries(evidence.validation.usageCoverage).map(
              ([kind, ids]) => (
                <div key={kind}>
                  <strong>{kind}</strong>
                  <pre>{ids.join("\n") || "—"}</pre>
                </div>
              ),
            )}
          </Details>
        </>
      )}
      {evidence && (
        <>
          <div className="diff-revisions">
            <code>{shortRevision(evidence.observedRevision)}</code> →{" "}
            <code>
              {evidence.addressedRevision
                ? shortRevision(evidence.addressedRevision)
                : "—"}
            </code>
          </div>
          <div className="source-diff-list">
            {evidence.diff.map((entry) => (
              <UiButton variant="ghost" size="sm"
                key={entry.path}
                disabled={busy}
                onClick={() => void load(undefined, entry.path)}
              >
                <code>{entry.path}</code>
                <Badge>
                  {entry.beforeHash === null
                    ? localized("Добавлен")
                    : entry.afterHash === null
                      ? localized("Удалён")
                      : localized("Изменён")}
                </Badge>
              </UiButton>
            ))}
            {evidence.diffStatus === "available" && !evidence.diff.length && (
              <p className="muted">
                {localized("Изменений исходников между этими ревизиями нет.")}</p>
            )}
          </div>
          {evidence.nextCursor && (
            <Button
              disabled={busy}
              onClick={() => void load(evidence.nextCursor)}
            >
              {localized("Ещё изменённые файлы")}</Button>
          )}
          {evidence.warnings.map((item, index) => (
            <Notice key={index}>{commentEvidenceWarning(item.code)}</Notice>
          ))}
        </>
      )}
      {error && <Notice error>{error}</Notice>}
      {file && (
        <Dialog
          title={localized("Изменения · %1", file.path)}
          wide
          onClose={() => setFile(null)}
        >
          <div className="dialog-body">
            {file.contentUnavailable ? (
              <Notice>
                {file.contentUnavailable === "binary"
                  ? localized("Двоичный файл. Сравнение по хешам.")
                  : localized("Файл превышает размер текстового просмотра. Сравнение по хешам.")}
              </Notice>
            ) : (
              <div className="source-comparison">
                <section>
                  <h3>{localized("До замечания")}</h3>
                  <pre>
                    {file.beforeContent ??
                      (file.beforeHash === null
                        ? localized("Файла нет")
                        : localized("Текст недоступен"))}
                  </pre>
                </section>
                <section>
                  <h3>{localized("После исправления")}</h3>
                  <pre>
                    {file.afterContent ??
                      (file.afterHash === null
                        ? localized("Файла нет")
                        : localized("Текст недоступен"))}
                  </pre>
                </section>
              </div>
            )}
            <dl className="property-list">
              <dt>{localized("До")}</dt>
              <dd className="mono">{file.beforeHash ?? "—"}</dd>
              <dt>{localized("После")}</dt>
              <dd className="mono">{file.afterHash ?? "—"}</dd>
            </dl>
            <footer>
              <Button onClick={() => setFile(null)}>{localized("Закрыть")}</Button>
            </footer>
          </div>
        </Dialog>
      )}
    </section>
  );
}
