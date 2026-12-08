import { useEffect, useState } from "react";
import type { Rect } from "../contracts/common.js";
import type { RenderRecord } from "../contracts/render.js";
import type { Anchor } from "../contracts/review.js";
import { anchorClickPoint, containsRect, sameScene } from "../contracts/review-geometry.js";
import type { PreviewContext } from "./Preview.js";

export function useCommentDraftBinding(
  target: Anchor | null, original: RenderRecord | null, current: RenderRecord | undefined,
  context: PreviewContext | undefined, rebind: boolean,
) {
  const [verified, setVerified] = useState<{ key: string; rect?: Rect } | null>(null);
  const replacement = rebind && target && original && current && current.renderId !== original.renderId &&
    current.artboardId === target.artboardId && current.projectId === original.projectId &&
    current.workingCopyId === original.workingCopyId && sameScene(current, original) && context?.record.channelId === current.channelId;
  const nodeId = replacement && target.kind === "node" ? target.nodeId : undefined;
  const instance = target?.instanceId;
  const query = replacement ? context.queryRect : undefined;
  const key = JSON.stringify([current?.channelId, nodeId, instance]);
  useEffect(() => {
    setVerified(null);
    if (query && nodeId) return query(nodeId, instance, rect => setVerified({ key, rect }));
  }, [key, query, nodeId, instance]);
  if (!replacement || !query) return null;
  const rect = target.kind === "region" ? target.rect : verified?.key === key ? verified.rect : undefined;
  if (!rect) return null;
  if (target.kind === "region" && !containsRect({ ...context.scroll, ...current.viewport }, rect)) return null;
  const point = anchorClickPoint(target, rect);
  return { record: current, scroll: context.scroll, target: { ...target, rect,
    hints: { ...target.hints, relativePoint: point } } };
}
