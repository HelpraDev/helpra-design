import { expect, it } from 'vitest';
import { t3ThreadRef, type AgentTarget } from '../../src/contracts/agent-providers.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { canSendCommentIntent, captureCommentIntent } from '../../src/ui/commentSendIntent.js';

function recipient(id: string): AgentTarget {
  return { providerId: 't3code', instanceId: 'local', targetRef: t3ThreadRef(id), label: id,
    project: { label: 'Design', match: 'exact' }, environment: { label: 'Local', locality: 'same-host' },
    transport: 'local-cli', state: 'busy', selectable: true,
    capabilities: { mode: 'push', imageModes: ['local-path'], idempotentDispatch: true, receiptLookup: true } };
}

it.each(['send', 'queue'] as const)('holds the original recipient and checks its availability for %s', mode => {
  const original = recipient('original');
  const other = recipient('other');
  const destination = keyOfTarget(original);
  const intent = captureCommentIntent(mode, { target: original, prepareSend: () => ({ version: 2, destination, sessionIde: 't3code' }) });
  expect(intent).toMatchObject({ mode, delivery: { destination } });
  if (!intent) throw new Error('Expected an intent');
  expect(canSendCommentIntent(intent, { targets: [other, original] })).toBe(true);
  expect(canSendCommentIntent(intent, { targets: [other] })).toBe(false);
  expect(canSendCommentIntent(intent, { targets: [other, { ...original, selectable: false }] })).toBe(false);
  expect(canSendCommentIntent(intent, { targets: [{ ...original, state: 'ready' }, other] })).toBe(mode === 'send');
});
