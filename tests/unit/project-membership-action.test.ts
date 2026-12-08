import { expect, test, vi } from 'vitest';
import { ExternalAuthError } from '../../src/ui/external/api.js';
import { saveProjectMembership } from '../../src/ui/external/project-membership-action.js';

test.each([
  new TypeError('Failed to fetch'),
  new DOMException('Connection closed', 'AbortError'),
  new ExternalAuthError('external_store_busy', undefined, 503),
  new ExternalAuthError('missing_reference', undefined, 404),
  new ExternalAuthError('precondition_required', undefined, 428),
  new ExternalAuthError('membership_conflict', undefined, 409),
])('refreshes after %s while preserving the write error even if refresh fails', async error => {
  const save = vi.fn().mockRejectedValue(error);
  const refresh = vi.fn().mockRejectedValue(new Error('Read failed'));
  await expect(saveProjectMembership(save, refresh)).rejects.toBe(error);
  expect(save).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test('keeps successful results and definite input errors on their existing paths', async () => {
  const refresh = vi.fn();
  const saved = { version: 1, memberCount: 1 };
  await expect(saveProjectMembership(async () => saved, refresh)).resolves.toBe(saved);
  const error = new ExternalAuthError('invalid_request', undefined, 400);
  await expect(saveProjectMembership(async () => { throw error; }, refresh)).rejects.toBe(error);
  expect(refresh).not.toHaveBeenCalled();
});
