import { describe, expect, it } from 'vitest';
import { requestDispatchSchema } from '../../src/contracts/agent-targets.js';
import { requestAgentDeliverySchema } from '../../src/contracts/agent-delivery.js';
import { t3ThreadRef, t3ThreadIdFromRef } from '../../src/contracts/agent-providers.js';

describe('agent contract versions', () => {
  const message = { workingCopyId: 'copy-a', messageId: 'message-a' };
  const destination = { providerId: 't3code', instanceId: 'runtime', targetRef: t3ThreadRef('opaque:non-uuid') };

  it('keeps the two request formats strict', () => {
    expect(requestDispatchSchema.parse({ ...message, ideId: 'orca' })).toMatchObject(message);
    expect(requestDispatchSchema.safeParse({ ...message, destination }).success).toBe(false);
    expect(requestAgentDeliverySchema.parse({ ...message, destination })).toMatchObject({ destination });
    expect(requestAgentDeliverySchema.parse({ ...message, retry: true })).toMatchObject({ retry: true });
    expect(requestAgentDeliverySchema.safeParse({ ...message, destination, ideId: 'orca' }).success).toBe(false);
    expect(requestAgentDeliverySchema.safeParse(message).success).toBe(false);
  });

  it('preserves opaque IDs and rejects flags, control characters and foreign refs', () => {
    expect(t3ThreadIdFromRef(destination.targetRef)).toBe('opaque:non-uuid');
    for (const targetRef of ['orca', 't3code:thread:--help', 't3code:thread:bad\nref', 't3code:thread:']) {
      expect(requestAgentDeliverySchema.safeParse({ ...message, destination: { ...destination, targetRef } }).success).toBe(false);
    }
  });
});
