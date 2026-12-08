import type { RenderRecord } from "../contracts/render.js";

export interface PreviewRecovery {
  previous: RenderRecord;
  record: RenderRecord;
}

export function documentKey(record: RenderRecord): string {
  return `${record.channelId}/${record.renderId}`;
}

export function previewCandidate(requested: RenderRecord, current: RenderRecord | undefined, recovery: PreviewRecovery | undefined,
  transitioning: boolean, hold: boolean) {
  const target = !transitioning && (!current || documentKey(current) !== documentKey(requested)) ? requested : undefined;
  const evictedKey = recovery && documentKey(recovery.previous);
  const matchesCurrent = current && documentKey(current) === evictedKey;
  const matchesTarget = target && documentKey(target) === evictedKey;
  const replacement = matchesCurrent || matchesTarget ? recovery : undefined;
  const record = replacement?.record ?? target;
  return record && { record, recovery: replacement, holdReveal: Boolean(current && hold) };
}
