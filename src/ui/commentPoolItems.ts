import { z } from 'zod';
import type { CommentPoolThreadRef } from '../contracts/comment-pool.js';
import { idSchema } from '../contracts/common.schemas.js';

// Root comments keep their original persisted thread key.
export function poolItemKey(threadId: string, replyId?: string): string {
  return replyId ? threadId + '/' + replyId : threadId;
}

export function poolItemTarget(key: string) {
  const [threadId = '', replyId] = key.split('/');
  return { threadId, replyId };
}

export const poolItemKeySchema = z.string().max(401).refine(key =>
  key.split('/').length <= 2 && key.split('/').every(part => idSchema.safeParse(part).success));

export function poolRequestKeys(threads: CommentPoolThreadRef[]): string[] {
  return threads.flatMap(({ threadId, includeRoot, replyIds }) => [
    ...(includeRoot === false ? [] : [threadId]),
    ...(replyIds?.map(id => poolItemKey(threadId, id)) ?? []),
  ]);
}

export function poolRequestThreads(items: ReadonlyArray<{ key: string; version: number }>): CommentPoolThreadRef[] {
  const groups = new Map<string, { version: number; root: boolean; replies: string[] }>();
  for (const { key, version } of items) {
    const { threadId, replyId } = poolItemTarget(key);
    const group = groups.get(threadId) ?? { version, root: false, replies: [] };
    if (replyId) group.replies.push(replyId);
    else group.root = true;
    groups.set(threadId, group);
  }
  return [...groups].map(([threadId, { version, root, replies }]) => ({
    threadId, expectedThreadVersion: version,
    ...(root ? {} : { includeRoot: false }),
    ...(replies.length ? { replyIds: replies } : {}),
  }));
}
