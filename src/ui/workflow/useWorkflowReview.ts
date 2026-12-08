import { useCallback, useEffect, useState } from "react";
import { workflowCatalogSchema, workflowReviewSchema, type WorkflowCatalog, type WorkflowReview } from "../../contracts/workflow.js";
import type { DesignClient } from "../api.js";
import { ApiError } from "../ApiError.js";

interface ReviewSnapshot {
  catalog: WorkflowCatalog;
  review: WorkflowReview;
}

function isOlder(next: WorkflowReview, latest: WorkflowReview) {
  return next.reviewSequence < latest.reviewSequence || next.workflowVersion < latest.workflowVersion ||
    next.visibilityVersion < latest.visibilityVersion;
}

async function loadSnapshot(client: DesignClient, workingCopyId: string, signal: AbortSignal): Promise<ReviewSnapshot> {
  const page = (cursor?: string) => client.operation("design_get_artboard_workflow", {
    workingCopyId, limit: 200, cursor,
  }, workflowReviewSchema, signal);
  const [catalog, first] = await Promise.all([
    client.operation("design_list_workflow_statuses", { workingCopyId }, workflowCatalogSchema, signal),
    page(),
  ]);
  if (first.workflowVersion !== catalog.workflowVersion) throw new ApiError("workflow_conflict", "Workflow changed during the read.");
  const items = [...first.items];
  const cursors = new Set<string>();
  let cursor = first.nextCursor;
  while (cursor) {
    if (cursors.has(cursor)) throw new ApiError("invalid_response", "Repeated workflow cursor.");
    cursors.add(cursor);
    const next = await page(cursor);
    items.push(...next.items);
    cursor = next.nextCursor;
  }
  return { catalog, review: { ...first, items, nextCursor: undefined } };
}

function patchReview(snapshot: ReviewSnapshot, updated: WorkflowReview): ReviewSnapshot {
  if (isOlder(updated, snapshot.review) || updated.workflowVersion !== snapshot.catalog.workflowVersion ||
    updated.visibilityVersion !== snapshot.review.visibilityVersion || updated.contentRevision !== snapshot.review.contentRevision) return snapshot;
  const changes = new Map(updated.items.map(item => [item.artboardId, item]));
  return { catalog: snapshot.catalog, review: {
    ...updated, items: snapshot.review.items.map(item => changes.get(item.artboardId) ?? item),
  } };
}

export function useWorkflowReview(client: DesignClient, workingCopyId: string, contentRevision: string, changes: number) {
  const [result, setResult] = useState<{ client: DesignClient; copy: string; snapshot?: ReviewSnapshot; error?: unknown }>();
  const [attempt, setAttempt] = useState(0);
  const enabled = client.identity?.mode === "external" && client.can("design_get_artboard_workflow");
  const reload = useCallback(() => setAttempt(value => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const load = () => loadSnapshot(client, workingCopyId, controller.signal);
    const stillCurrent = (previous: typeof result) => previous?.copy === workingCopyId && previous.client === client;
    void load().catch((cause: unknown) => {
      if (!controller.signal.aborted && cause instanceof ApiError && ["workflow_conflict", "cursor_conflict"].includes(cause.code)) return load();
      throw cause;
    }).then(snapshot => {
      if (controller.signal.aborted) return;
      setResult(previous => stillCurrent(previous) && previous?.snapshot && isOlder(snapshot.review, previous.snapshot.review)
        ? previous : { client, copy: workingCopyId, snapshot });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult(previous => ({
        client, copy: workingCopyId, snapshot: stillCurrent(previous) ? previous?.snapshot : undefined, error,
      }));
    });
    return () => controller.abort();
  }, [client, workingCopyId, enabled, contentRevision, changes, attempt]);

  const apply = useCallback((update: WorkflowReview) => {
    setResult(previous => previous?.client === client && previous.copy === workingCopyId && previous.snapshot
      ? { ...previous, snapshot: patchReview(previous.snapshot, update) } : previous);
    reload();
  }, [client, workingCopyId, reload]);
  const current = enabled && result?.client === client && result.copy === workingCopyId ? result : undefined;
  return { enabled, snapshot: current?.snapshot, error: current?.error, reload, apply };
}

export type WorkflowReviewState = ReturnType<typeof useWorkflowReview>;
