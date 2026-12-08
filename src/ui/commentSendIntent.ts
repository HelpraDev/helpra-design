import type { AgentTarget } from '../contracts/agent-providers.js';
import { sameAgentTarget } from '../shared/agent-dispatch.js';
import type { AgentDelivery } from './AgentTargetPicker.js';
import type { CommentDeliveryMode } from './commentDeliveryPreference.js';
import type { DeliveryIntent } from './commentDeliveryFailures.js';
import type { CommentPool } from './useCommentPool.js';

export type CommentSendIntent = { mode: 'save' | 'pool' } |
  { mode: 'send' | 'queue'; delivery: DeliveryIntent; target: AgentTarget };

export function captureCommentIntent(mode: CommentDeliveryMode, delivery: Pick<AgentDelivery, 'prepareSend' | 'target'>): CommentSendIntent | undefined {
  if (mode === 'save' || mode === 'pool') return { mode };
  const intent = delivery.prepareSend(true);
  if (intent && delivery.target) return { mode, delivery: intent, target: delivery.target };
}

export function canSendCommentIntent(intent: CommentSendIntent, delivery: Pick<AgentDelivery, 'targets'>, pool?: Pick<CommentPool, 'sending' | 'full'>): boolean {
  if (intent.mode === 'save') return true;
  if (pool?.sending) return false;
  if (intent.mode === 'pool') return Boolean(pool && !pool.full);
  if (!('target' in intent)) return false;
  const target = delivery.targets.find(target => sameAgentTarget(target, intent.target));
  return Boolean(target?.selectable && (intent.mode !== 'queue' || target.providerId === 't3code' && target.state === 'busy'));
}
