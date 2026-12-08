import { useState, type ReactNode } from 'react';
import { AgentTargetPicker, type AgentDelivery } from './AgentTargetPicker.js';
import { usePreferredCommentDeliveryMode, writeCommentDeliveryMode, type CommentDeliveryMode } from './commentDeliveryPreference.js';
import { commentDeliveryModes } from './commentPoolCopy.js';
import type { CommentSendIntent } from './commentSendIntent.js';
import { ActionMenu, type ActionMenuSection, Button as UiButton } from '@helpra/ui/primitives';
import { useCanvasSurface } from './external/canvas-surface.js';
import { Button, Icon, type IconName } from './primitives.js';
import type { CommentPool } from './useCommentPool.js';
import { useWorkbenchLanguage, type Language } from './workbenchI18n.js';

const modes = [
  { id: 'send', icon: 'send' },
  { id: 'queue', icon: 'layers' },
  { id: 'pool', icon: 'inbox' },
  { id: 'save', icon: 'comment' },
] as const satisfies readonly { id: CommentDeliveryMode; icon: IconName }[];
export type { CommentDeliveryMode } from './commentDeliveryPreference.js';

export function hasCommentAgentPicker(delivery: AgentDelivery): boolean {
  return delivery.available || !delivery.personal && (delivery.hasT3 || delivery.orcaDiscoveryIncomplete || delivery.data.selectionState === 'stale');
}

export function useCommentDeliveryMode(delivery: AgentDelivery, pool?: CommentPool, initialMode?: CommentDeliveryMode) {
  const preferred = usePreferredCommentDeliveryMode();
  const [restoredMode, setRestoredMode] = useState(initialMode);
  const choice = restoredMode ?? preferred;
  const canSend = Boolean(delivery.prepareSend(true)) && !pool?.sending;
  const target = delivery.target;
  const canQueue = target?.providerId === 't3code' && target.state === 'busy';
  const available = {
    send: canSend,
    queue: canSend && canQueue,
    pool: Boolean(pool && !pool.sending && !pool.full),
    save: true,
  };
  const hasAgentPicker = hasCommentAgentPicker(delivery);
  const configured = Boolean(pool || hasAgentPicker);
  const mode = configured && available[choice] ? choice : 'save';
  return {
    mode, available, configured, showAgent: delivery.local || hasAgentPicker,
    select(value: CommentDeliveryMode) {
      setRestoredMode(undefined);
      writeCommentDeliveryMode(value);
    },
  };
}

function commentDeliveryOptions(language: Language, { mode, select, available }: ReturnType<typeof useCommentDeliveryMode>): ActionMenuSection[] {
  const copy = commentDeliveryModes[language];
  const items = modes.map(({ id, icon }) => ({
    id, icon: <Icon name={icon} size={14} />,
    label: id === 'queue' && !available.queue
      ? <span aria-description={copy.queueUnavailable} data-tooltip={copy.queueUnavailable} data-tooltip-passive="">{copy[id]}</span>
      : copy[id],
    checked: mode === id, disabled: !available[id],
    onSelect: () => select(id),
  }));
  return [{ id: 'delivery', items: items.slice(0, -1) }, { id: 'local-comment', items: items.slice(-1) }];
}

export function CommentDeliveryActions({ delivery, selection, disabled, enabled = true, activeIntent, alwaysShowOptions, form, children }: {
  delivery: AgentDelivery;
  selection: ReturnType<typeof useCommentDeliveryMode>;
  disabled: boolean;
  enabled?: boolean;
  activeIntent?: CommentSendIntent;
  alwaysShowOptions?: boolean;
  form?: string;
  children: ReactNode;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = commentDeliveryModes[language];
  const { available, configured, showAgent } = selection;
  const mode = activeIntent?.mode ?? selection.mode;
  const fixedTarget = activeIntent && 'target' in activeIntent ? activeIntent.target : undefined;
  const busy = Boolean(activeIntent);
  return <div className="comment-compose-actions comment-delivery-actions">
    {enabled && (showAgent || fixedTarget) &&
      <AgentTargetPicker delivery={fixedTarget ? { ...delivery, target: fixedTarget } : delivery} dot disabled={busy} />}
    {enabled && (configured || alwaysShowOptions || fixedTarget)
      ? <CommentDeliverySplit label={copy[mode]} optionsLabel={copy.options} sections={commentDeliveryOptions(language, selection)}
          form={form} reply={form !== undefined} variant={mode === 'save' ? 'default' : 'primary'} busy={busy} disabled={disabled || !available[mode]} />
      : children}
  </div>;
}

export function CommentDeliverySplit({ label, optionsLabel, sections, disabled, busy, variant = 'primary', form, reply }: {
  label: string;
  optionsLabel: string;
  sections: ActionMenuSection[];
  disabled: boolean;
  busy?: boolean;
  variant?: 'primary' | 'default';
  form?: string;
  reply?: boolean;
}) {
  const { portal } = useCanvasSurface();
  const triggerVariant = variant === "default" ? "secondary" : variant;
  return <div className="comment-pool-split" data-reply-menu={reply || undefined}>
    <Button type="submit" form={form} variant={variant} disabled={disabled}>{label}</Button>
    <ActionMenu sections={sections} triggerLabel={optionsLabel} menuLabel={optionsLabel} portalContainer={portal}
      popupClassName={reply ? "context-menu-comment-delivery reply-delivery-menu" : "context-menu-comment-delivery"} triggerAppearance="plain"
      renderTrigger={({ title: _title, style: _style, ...buttonProps }) => <UiButton variant={triggerVariant} size="sm"
        {...buttonProps} data-tooltip={optionsLabel} className="button comment-pool-options" disabled={busy || buttonProps.disabled}>
        <Icon name="arrow" size={14} />
      </UiButton>} />
  </div>;
}
