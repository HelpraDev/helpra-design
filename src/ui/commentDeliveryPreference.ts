import { useSyncExternalStore } from 'react';

export const commentDeliveryModeKey = 'helpra-design:comment-delivery-mode';
const commentDeliveryModeIds = ['send', 'queue', 'pool', 'save'] as const;
export type CommentDeliveryMode = typeof commentDeliveryModeIds[number];

let unsavedMode: CommentDeliveryMode | undefined;
const listeners = new Set<() => void>();

function isDeliveryMode(value: unknown): value is CommentDeliveryMode {
  return commentDeliveryModeIds.some(mode => mode === value);
}

export function readCommentDeliveryMode(): CommentDeliveryMode {
  if (unsavedMode) return unsavedMode;
  try {
    const value = localStorage.getItem(commentDeliveryModeKey);
    return isDeliveryMode(value) ? value : 'send';
  } catch { return 'send'; }
}

export function writeCommentDeliveryMode(mode: CommentDeliveryMode): void {
  try {
    localStorage.setItem(commentDeliveryModeKey, mode);
    unsavedMode = undefined;
  } catch { unsavedMode = mode; }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  function onStorage(event: StorageEvent) {
    if (event.key === commentDeliveryModeKey || event.key === null) {
      unsavedMode = undefined;
      listener();
    }
  }
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function usePreferredCommentDeliveryMode(): CommentDeliveryMode {
  return useSyncExternalStore(subscribe, readCommentDeliveryMode, () => 'send');
}
