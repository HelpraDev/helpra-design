import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { RevisionComposer } from '../../src/ui/approvals/RevisionComposer.js';
import { revisionDeliveryModes, revisionHasContent } from '../../src/ui/approvals/revisionComposerState.js';
import type { DeliveryIntent } from '../../src/ui/commentDeliveryFailures.js';

const agent: DeliveryIntent = { version: 1, destination: { ideId: 'fixture-agent', targetRef: 'fixture-thread' } };
const pool = { full: false, sending: false };
afterEach(() => vi.unstubAllGlobals());

it('routes each revision mode to the corresponding approval intent', () => {
  expect(revisionDeliveryModes('send', agent, pool)).toMatchObject({ mode: 'send', intent: agent });
  expect(revisionDeliveryModes('pool', agent, pool)).toMatchObject({ mode: 'pool', intent: 'pool' });
  expect(revisionDeliveryModes('save', agent, pool)).toMatchObject({ mode: 'save', intent: undefined });
});

it('allows a revision without an agent on cloud or after losing the selected agent', () => {
  expect(revisionDeliveryModes('send')).toEqual({
    available: { send: false, pool: false, save: true }, mode: 'save', intent: undefined,
  });
  expect(revisionDeliveryModes('pool', undefined, pool).intent).toBe('pool');
  expect(revisionDeliveryModes('pool', agent, { ...pool, full: true }).mode).toBe('save');
  expect(revisionDeliveryModes('send', agent, { ...pool, sending: true }).mode).toBe('save');
});

it('requires trimmed text or a successfully attached image', () => {
  expect(revisionHasContent(' \n ', 0)).toBe(false);
  expect(revisionHasContent('Adjust spacing', 0)).toBe(true);
  expect(revisionHasContent('', 1)).toBe(true);
});

it('renders a labelled close button and a disabled submit with available delivery options for an empty draft', () => {
  vi.stubGlobal('CSS', { supports: () => false });
  const html = renderToStaticMarkup(createElement(RevisionComposer, {
    initialText: ' ', busy: false, savedApproval: { artboardId: 'board', pageId: 'page', approval: null },
    onSave: vi.fn(), onClose: vi.fn(), onRecovered: vi.fn(), onClearError: vi.fn(),
  }));
  expect(html).toContain('aria-label="Закрыть форму переделки"');
  expect(html).toContain('placeholder="Что изменить?"');
  expect(html).toMatch(/<button[^>]*(?=[^>]*\btype="submit")(?=[^>]*\bdisabled="")[^>]*>/);
  expect(html).toContain('aria-label="Способ отправки"');
  expect(html).not.toContain('type="checkbox"');
  expect(html).not.toContain('<select');
});
