import { afterEach, expect, test, vi } from 'vitest';
import { previewEventSchema, PREVIEW_PROTOCOL } from '../../src/contracts/render.js';
import { handlePreviewNavigationKey } from '../../src/render/runtime-keyboard.js';

function escape(fields: Partial<Pick<KeyboardEvent, 'isComposing' | 'keyCode' | 'repeat'>> = {}) {
  return Object.assign(new Event('keydown', { cancelable: true }), {
    key: 'Escape', keyCode: 0, isComposing: false, repeat: false,
    altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    ...fields,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('comment placement owns Escape in the preview with one intent per key press', () => {
  const send = vi.fn();
  const suppress = vi.fn((event: Event) => event.preventDefault());
  const key = escape();
  expect(handlePreviewNavigationKey(key, 'comment', false, send, suppress)).toBe(true);
  expect(suppress).toHaveBeenCalledExactlyOnceWith(key);
  expect(send).toHaveBeenCalledExactlyOnceWith('cancel-comment', {});

  handlePreviewNavigationKey(escape({ repeat: true }), 'comment', false, send, suppress);
  expect(handlePreviewNavigationKey(escape({ isComposing: true }), 'comment', false, send, suppress)).toBe(false);
  expect(handlePreviewNavigationKey(escape({ keyCode: 229 }), 'comment', false, send, suppress)).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
});

test('interactive preview forwards Escape after local handlers have a chance to consume it', () => {
  vi.useFakeTimers();
  vi.stubGlobal('ShadowRoot', class {});
  vi.stubGlobal('document', { querySelector: () => null, querySelectorAll: () => [] });
  const send = vi.fn();
  const suppress = vi.fn();
  const consumed = escape();
  handlePreviewNavigationKey(consumed, 'view', false, send, suppress);
  handlePreviewNavigationKey(escape(), 'view', false, send, suppress);
  expect(send).not.toHaveBeenCalled();
  consumed.preventDefault();
  vi.runAllTimers();
  expect(send).toHaveBeenCalledExactlyOnceWith('cancel-comment', {});
  expect(suppress).not.toHaveBeenCalled();
});

test('preview Escape accepts only the versioned cancellation envelope and an empty payload', () => {
  const event = { protocol: PREVIEW_PROTOCOL, version: 1, channelId: 'session', renderId: 'render',
    type: 'cancel-comment', payload: {} };
  expect(previewEventSchema.safeParse(event).success).toBe(true);
  expect(previewEventSchema.safeParse({ ...event, version: 2 }).success).toBe(false);
  expect(previewEventSchema.safeParse({ ...event, payload: { key: 'Escape' } }).success).toBe(false);
});
