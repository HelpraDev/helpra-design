import type { DeliveryIntent } from "../commentDeliveryFailures.js";
import type { CommentPool } from "../useCommentPool.js";

export type RevisionMode = "send" | "pool" | "save";
export type RevisionPool = Pick<CommentPool, "full" | "sending">;

export function revisionDeliveryModes(requested: RevisionMode, destination?: DeliveryIntent, pool?: RevisionPool) {
  const available = { send: Boolean(destination) && !pool?.sending, pool: Boolean(pool && !pool.full && !pool.sending), save: true };
  const mode = available[requested] ? requested : "save";
  return { available, mode, intent: mode === "pool" ? "pool" as const : mode === "send" ? destination : undefined };
}

export function revisionHasContent(text: string, attachmentCount: number) {
  return Boolean(text.trim() || attachmentCount);
}
