import type { Thread } from '../contracts/review.js';

export function messageOwner(thread: Thread, messageId: string): unknown {
  if (thread.messages[0]?.id === messageId) return thread.extensions?.externalOwnerId;
  const owners = thread.extensions?.externalMessageOwners;
  if (owners && typeof owners === 'object' && !Array.isArray(owners) && Object.hasOwn(owners, messageId)) return owners[messageId];
  return undefined;
}

export function recordMessageOwner(thread: Thread, messageId: string, userId: string): Thread['extensions'] {
  const stored = thread.extensions?.externalMessageOwners;
  const owners = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  return { ...thread.extensions, externalMessageOwners: { ...owners, [messageId]: userId } };
}
