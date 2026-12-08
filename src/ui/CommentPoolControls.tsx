import { Button as UiButton } from "@helpra/ui/primitives";
import type { MouseEvent } from 'react';
import type { Thread } from '../contracts/review.js';
import { AgentTargetPicker } from './AgentTargetPicker.js';
import { commentPoolCopy } from './commentPoolCopy.js';
import { useContextMenu, type ContextMenuItem } from './ContextMenu.js';
import { IconButton, Button, Icon } from './primitives.js';
import type { CommentPool } from './useCommentPool.js';
import { currentLanguage, useWorkbenchLanguage } from './workbenchI18n.js';

export function CommentPoolSegment({ pool, onShow }: { pool?: CommentPool; onShow: () => void }) {
  const { language } = useWorkbenchLanguage();
  const copy = commentPoolCopy[language];
  const menu = useContextMenu();
  const count = pool?.count ?? 0;
  function showOptions(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (!pool) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    menu?.open({ x: event.clientX || bounds.left, y: bounds.bottom + 6, label: copy.queued, items: [
      { id: 'show-comment-pool', icon: 'layers', label: copy.show, onSelect: onShow },
      { id: 'clear-comment-pool', icon: 'close', label: copy.clear, disabled: pool.sending, onSelect: pool.clear },
    ] });
  }
  return <>
    {pool?.recipientPicker && count > 0 && !pool.sending &&
      <div className="comment-pool-recipient"><AgentTargetPicker delivery={pool.recipientPicker} compact /></div>}
    <div className="comment-pool-segment" data-open={count > 0 ? '' : undefined} data-wide={count > 9 ? '' : undefined}>
      {pool && count > 0 && <Button variant="ghost" icon="send" aria-label={copy.send(count)} data-tooltip={copy.send(count)}
        aria-disabled={pool.sending || !pool.readyToSendPool} aria-busy={pool.sending} onClick={pool.send} onContextMenu={showOptions}>
        <span aria-hidden="true">{count}</span>
      </Button>}
    </div>
  </>;
}

export function poolThreadMenuItem(pool: CommentPool | undefined, thread: Thread): ContextMenuItem | undefined {
  if (!pool) return undefined;
  const copy = commentPoolCopy[currentLanguage()];
  const queued = pool.hasThread(thread.id);
  if (!queued && !pool.canToggle(thread)) return undefined;
  return {
    id: 'toggle-comment-pool', label: queued ? copy.remove : copy.addExisting, icon: queued ? 'close' : 'plus',
    disabled: pool.sending || !queued && pool.full,
    onSelect: () => queued ? pool.toggleThread(thread, []) : pool.toggle(thread),
  };
}

export function CommentPoolThreadButton({ pool, thread, footerMessages, sent = false }: {
  pool?: CommentPool; thread: Thread; footerMessages?: ReadonlyArray<string | undefined>; sent?: boolean;
}) {
  const { language } = useWorkbenchLanguage();
  if (!pool) return null;
  const copy = commentPoolCopy[language];
  const queued = pool.hasThread(thread.id);
  if (!queued && !footerMessages?.length && !pool.canToggle(thread)) return null;
  const label = queued ? copy.remove : footerMessages ? copy.addToPool : copy.addExisting;
  const disabled = pool.sending || !queued && pool.full;
  if (!footerMessages && sent && !queued) return (
    <UiButton variant="ghost" size="sm" type="button" className="discussion-sent-pool" aria-label={copy.addToPool}
      aria-description={copy.sent} disabled={disabled} onClick={() => pool.toggle(thread)}>
      <span aria-hidden="true">{copy.sent}</span>
      <span aria-hidden="true">{copy.add}</span>
    </UiButton>
  );
  return <IconButton size="sm" type="button" className="discussion-icon-btn"
    aria-label={label} data-tooltip={label} disabled={disabled}
    onClick={() => {
      if (queued || footerMessages?.length) pool.toggleThread(thread, footerMessages ?? []);
      else pool.toggle(thread);
    }} icon={<Icon name={queued ? 'close' : 'plus'} size={14} />} />;
}
