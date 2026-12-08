import { expect, it } from 'vitest';
import type { AgentTarget } from '../../src/contracts/agent-providers.js';
import { activeIde, activeIdeProviders, preferredIdeTarget } from '../../src/shared/ide-selection.js';

const orca: AgentTarget = {
  providerId: 'orca', instanceId: 'orca', targetRef: 'orca_session_id:fixture', label: 'Review',
  project: { label: 'Fixture', match: 'exact' }, environment: { label: 'Workstation', locality: 'same-host' },
  transport: 'local-cli', selectable: true, state: 'ready',
  capabilities: { mode: 'push', imageModes: [], idempotentDispatch: false, receiptLookup: false },
};
const nativeOrca: AgentTarget = { ...orca, providerId: 'host', instanceId: 'orca-host', transport: 'host-bridge' };
const t3: AgentTarget = { ...orca, providerId: 't3code', instanceId: 'local-t3', targetRef: 't3code:thread:review', label: 'Design review' };
const anotherThread = { ...t3, targetRef: 't3code:thread:layout', label: 'Layout review' };
const webhook: AgentTarget = { ...orca, providerId: 'webhook', instanceId: 'webhook', targetRef: 'fixture', label: 'Webhook', transport: 'webhook' };

const rows = (...targets: AgentTarget[]) => targets.map(target => ({ target }));

it('shows each available IDE once, regardless of host bridge and thread count', () => {
  expect(activeIdeProviders([orca, t3, nativeOrca, anotherThread, webhook])).toEqual(['orca', 't3code']);
  expect(activeIdeProviders([{ ...orca, selectable: false }, webhook])).toEqual([]);
});

it('honours the session preference and retains the selected thread within that IDE', () => {
  expect(activeIde(['orca', 't3code'], 't3code')).toBe('t3code');
  expect(preferredIdeTarget(rows(orca, t3, anotherThread), 't3code', anotherThread)?.target).toBe(anotherThread);
});

it('falls back at the IDE level and only chooses a destination in the resolved IDE', () => {
  const unavailable = { ...t3, selectable: false };
  const choices = [unavailable, orca, webhook];
  const fallback = activeIde(activeIdeProviders(choices), 't3code');
  expect(fallback).toBe('orca');
  expect(preferredIdeTarget(rows(...choices), fallback)?.target).toBe(orca);
  expect(preferredIdeTarget(rows(...choices), 't3code')).toBeUndefined();
  expect(preferredIdeTarget(rows(orca, t3), 't3code')?.target).toBe(t3);
  expect(preferredIdeTarget(rows(unavailable, webhook), 't3code')).toBeUndefined();
  expect(activeIde([], 't3code')).toBeUndefined();
  const bridged: AgentTarget = { ...orca, transport: 'personal-bridge', targetRef: 'orca_session_id:other-chat' };
  expect(preferredIdeTarget(rows(orca, bridged), 'orca')).toBeUndefined();
  expect(preferredIdeTarget(rows(orca, bridged), 'orca', bridged)?.target).toBe(bridged);
});
