import { localized } from "./localizedCopy.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { usagesSchema, type Usages } from "./models.js";

/** A cursor always stays with the component filter and revision that produced it. */
export function useUsages(
  client: DesignClient,
  workingCopyId: string,
  componentId: string | undefined,
  revision: string,
  auto = false,
) {
  const key = `${workingCopyId}:${componentId ?? ""}:${revision}`;
  const request = useRef<AbortController | null>(null);
  const [stored, setStored] = useState<{ key: string; value: Usages } | null>(
    null,
  );
  const [failure, setFailure] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const result = stored?.key === key ? stored.value : null;

  const load = useCallback(async () => {
    if (!componentId) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailure(null);
    try {
      const value = await client.operation(
        "design_find_usages",
        { workingCopyId, componentId, limit: 200 },
        usagesSchema,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        if (value.contentRevision !== revision)
          throw new Error(
            localized("Исходники изменились. Обновите список использований."),
          );
        setStored({ key, value });
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        setFailure({ key, message: errorMessage(reason) });
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [client, workingCopyId, componentId, revision, key]);

  useEffect(() => {
    request.current?.abort();
    setStored(null);
    setFailure(null);
    setBusy(false);
    if (auto) void load();
    return () => request.current?.abort();
  }, [load, auto]);

  async function loadMore() {
    if (!result?.nextCursor || !componentId) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFailure(null);
    try {
      const next = await client.operation(
        "design_find_usages",
        { workingCopyId, componentId, cursor: result.nextCursor, limit: 200 },
        usagesSchema,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        if (next.contentRevision !== result.contentRevision)
          throw new Error(
            localized("Ревизия списка изменилась. Повторите поиск использований."),
          );
        setStored({
          key,
          value: { ...next, usages: [...result.usages, ...next.usages] },
        });
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        setFailure({ key, message: errorMessage(reason) });
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return {
    result,
    busy,
    error: failure?.key === key ? failure.message : "",
    load,
    loadMore,
  };
}
