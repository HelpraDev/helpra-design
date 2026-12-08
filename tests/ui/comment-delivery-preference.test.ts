import { afterEach, expect, it, vi } from 'vitest';
import { commentDeliveryModeKey, readCommentDeliveryMode, writeCommentDeliveryMode } from '../../src/ui/commentDeliveryPreference.js';

afterEach(() => vi.unstubAllGlobals());

it('defaults to immediate delivery for missing and unknown stored values', () => {
  const getItem = vi.fn<(key: string) => string | null>().mockReturnValueOnce(null).mockReturnValueOnce('unknown');
  vi.stubGlobal('localStorage', { getItem });
  expect(readCommentDeliveryMode()).toBe('send');
  expect(readCommentDeliveryMode()).toBe('send');
  expect(getItem).toHaveBeenCalledWith(commentDeliveryModeKey);
});

it('uses one persistent selection and keeps an in-memory preference when storage is restricted', () => {
  let value: string | null = null;
  vi.stubGlobal('localStorage', {
    getItem: () => value,
    setItem: (key: string, mode: string) => {
      expect(key).toBe(commentDeliveryModeKey);
      value = mode;
    },
  });
  writeCommentDeliveryMode('pool');
  expect(value).toBe('pool');
  expect(readCommentDeliveryMode()).toBe('pool');
  vi.stubGlobal('localStorage', {
    getItem: () => { throw new Error('Storage unavailable'); },
    setItem: () => { throw new Error('Storage unavailable'); },
  });
  writeCommentDeliveryMode('save');
  expect(readCommentDeliveryMode()).toBe('save');
  writeCommentDeliveryMode('send');
  expect(readCommentDeliveryMode()).toBe('send');
});
