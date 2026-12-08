import type { EmbedContextMenuKind } from '../embed/types.js';
import type { BrowserHost } from './browserHost.js';
import { isEditableElement } from './contextMenuEditable.js';

export function openNativeContextMenu(host: BrowserHost | undefined, event: MouseEvent, target: Element | undefined): boolean {
  if (!host?.snapshot().capabilities.nativeContextMenu || !host.bridge.contextMenu) return false;
  const editable = isEditableElement(target ?? null);
  if (target?.closest('article[data-multiselect-member], [data-linked-system-id]') ||
      (target?.closest('[data-comment-pool-menu]') && !editable)) return false;
  const board = target?.closest<HTMLElement>('[data-artboard-id]');
  const thread = target?.closest<HTMLElement>('[data-thread-id]');
  const project = target?.closest<HTMLElement>('[data-working-copy-id]');
  const kind: EmbedContextMenuKind = editable ? 'text_input'
    : thread ? 'comment_thread' : board ? 'artboard' : project ? 'home_item' : 'empty_canvas';
  const targetId = thread?.dataset.threadId ?? board?.dataset.artboardId ?? project?.dataset.workingCopyId;
  host.bridge.contextMenu({ kind, x: event.clientX, y: event.clientY, targetId });
  return true;
}
