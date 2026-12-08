import { useCallback, useRef, useState } from "react";
import { z } from "zod";
import { ApiError } from "../ApiError.js";
import { useCachedResource } from "../external/resource-cache.js";

interface Page<Item> {
  items: Item[];
  nextCursor?: string;
}

export async function readWorkflowPages<Item, Result extends Page<Item>>(
  load: (signal: AbortSignal, cursor?: string) => Promise<Result>, pageCount: number, signal: AbortSignal,
): Promise<{ items: Item[]; last: Result; pageCount: number }> {
  let last = await load(signal);
  const items = [...last.items];
  const cursors = new Set<string>();
  let pagesRead = 1;
  while (pagesRead < pageCount && last.nextCursor) {
    signal.throwIfAborted();
    const cursor = last.nextCursor;
    if (cursors.has(cursor)) throw new ApiError("invalid_response", "Repeated history cursor.");
    cursors.add(cursor);
    last = await load(signal, cursor);
    items.push(...last.items);
    pagesRead += 1;
  }
  return { items, last, pageCount: pagesRead };
}

export function workflowPagesSchema<Item, Result extends Page<Item>>(item: z.ZodType<Item>, page: z.ZodType<Result>) {
  return z.object({ items: z.array(item), last: page, pageCount: z.number().int().positive() });
}

export function useWorkflowPages<Item, Result extends Page<Item>>(
  key: string, schema: z.ZodType<{ items: Item[]; last: Result; pageCount: number }>,
  load: (signal: AbortSignal, cursor?: string) => Promise<Result>, changes: number,
) {
  const pageCount = useRef(1);
  const [moreFailure, setMoreFailure] = useState<{ key: string; error: unknown }>();
  const read = useCallback((signal: AbortSignal) => readWorkflowPages<Item, Result>(load, pageCount.current, signal), [load]);
  const resource = useCachedResource(key, schema, read, changes);
  const current = resource.data;
  pageCount.current = current?.pageCount ?? 1;
  const reload = () => { setMoreFailure(undefined); void resource.refresh(true); };

  async function more() {
    const next = current?.last?.nextCursor;
    if (!next || resource.pending) return;
    setMoreFailure(undefined);
    try {
      await resource.mutate(data => data, () => load(new AbortController().signal, next), (data, last) =>
        data && { items: [...data.items, ...last.items], last, pageCount: data.pageCount + 1 });
    } catch (error) {
      if (error instanceof ApiError && error.code === "cursor_conflict") reload();
      else setMoreFailure({ key, error });
    }
  }

  const error = resource.failure?.error ?? (moreFailure?.key === key ? moreFailure.error : undefined);
  return { items: current?.items ?? [], last: current?.last, busy: resource.pending || !current && !error, error, more, reload };
}
