import { useEffect, useState } from "react";
import type { ChangeScope } from "../contracts/common.js";
import type { DomNode, RenderRecord } from "../contracts/render.js";
import { DesignClient, errorMessage } from "./api.js";
import { commentSaveTimeoutMs, withCommentDeadline } from "./commentDeadline.js";
import { localized } from "./localizedCopy.js";
import { inspectionSchema, type Inspection } from "./models.js";

/** Inspection remains active while the discussion tab is shown. */
export function useInspection(
  client: DesignClient,
  workingCopyId: string,
  record: RenderRecord | null,
  node: DomNode | null,
  onScope: (scope: ChangeScope) => void,
  enabled = true,
  commentScroll?: { x: number; y: number },
) {
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const x = commentScroll?.x, y = commentScroll?.y;
  useEffect(() => {
    setInspection(null);
    setError("");
    setPending(false);
    if (!enabled || !record || !node) return;
    const controller = new AbortController();
    setPending(true);
    void withCommentDeadline(commentSaveTimeoutMs, signal => client.operation(
        "design_inspect",
        {
          workingCopyId,
          ...(x !== undefined && y !== undefined ? { view: "comment", scroll: { x, y } } : {}),
          artboardId: record.artboardId,
          renderId: record.renderId,
          ...(node.nodeId ? { nodeId: node.nodeId } : {}),
          ...(node.instanceId ? { instanceId: node.instanceId } : {}),
        },
        inspectionSchema,
        signal,
      ), controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setInspection(result);
          if (
            (result.mappingStatus === "exact" ||
              result.componentMapping === "verified") &&
            result.component
          )
            onScope({ kind: "component", componentId: result.component.id });
        }
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(reason instanceof DOMException && reason.name === "TimeoutError"
          ? localized("Сервис временно недоступен. Повторите попытку.") : errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setPending(false);
      });
    return () => controller.abort();
  }, [client, workingCopyId, record, node, onScope, enabled, x, y]);
  return { inspection, pending, error };
}
