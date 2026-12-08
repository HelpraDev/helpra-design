import { useEffect, useState } from 'react';
import { containsRect } from '../contracts/review-geometry.js';
import type { Anchor } from '../contracts/review.js';
import type { RenderRecord } from '../contracts/render.js';
import type { DesignClient } from './api.js';
import { commentAttachmentTimeoutMs, withCommentDeadline } from './commentDeadline.js';
import { inspectionSchema } from './models.js';

export function useCommentGeometry(client: DesignClient, record: RenderRecord | undefined, target: Anchor | null,
  scroll: { x: number; y: number }, captureOriginal: boolean) {
  const required = record && target && (target.kind === 'node' ||
    target.rect && (captureOriginal || target.hints?.relativePoint) && !containsRect({ x: 0, y: 0, ...record.viewport }, target.rect));
  const renderId = required ? record.renderId : undefined;
  const workingCopyId = record?.workingCopyId;
  const artboardId = record?.artboardId;
  const x = target?.kind === 'node' ? scroll.x : 0, y = target?.kind === 'node' ? scroll.y : 0;
  const key = renderId && JSON.stringify([renderId, x, y]);
  const [result, setResult] = useState<{ key: string; failed: boolean }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key || !renderId || !workingCopyId || !artboardId) return;
    const lifecycle = new AbortController();
    const check = withCommentDeadline(commentAttachmentTimeoutMs, signal => client.operation('design_inspect', {
      workingCopyId, artboardId, renderId, view: 'comment', ...(x || y ? { scroll: { x, y } } : {}),
    }, inspectionSchema, signal), lifecycle.signal);
    const accept = (failed: boolean) => { if (!lifecycle.signal.aborted) setResult({ key, failed }); };
    void check.then(() => accept(false), () => accept(true));
    return () => lifecycle.abort();
  }, [client, workingCopyId, artboardId, renderId, key, x, y, attempt]);
  return {
    pending: Boolean(key && result?.key !== key),
    failed: Boolean(key && result?.key === key && result?.failed),
    retry() { setResult(undefined); setAttempt(value => value + 1); },
  };
}
