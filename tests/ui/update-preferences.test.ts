import { afterEach, expect, test, vi } from 'vitest';
import { rememberUpdate, updatePresentation } from '../../src/ui/update-preferences.js';

afterEach(() => { vi.unstubAllGlobals(); });

test('remembers toast visibility and dismissal independently for each version', async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: stored.get.bind(stored), setItem: stored.set.bind(stored) });
  expect(updatePresentation('1.0.1')).toBe('toast');
  rememberUpdate('1.0.1', 'seen');
  expect(updatePresentation('1.0.1')).toBe('pill');
  rememberUpdate('1.0.1', 'dismissed');
  expect(updatePresentation('1.0.1')).toBe('dismissed');
  vi.resetModules();
  const afterReload = await import('../../src/ui/update-preferences.js');
  expect(afterReload.updatePresentation('1.0.1')).toBe('dismissed');
  expect(afterReload.updatePresentation('1.0.2')).toBe('toast');
});
