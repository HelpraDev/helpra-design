import { afterEach, expect, test, vi } from 'vitest';
import { errorMessage } from '../../src/ui/api.js';
import { ApiError } from '../../src/ui/ApiError.js';

afterEach(() => vi.unstubAllGlobals());

test.each([
  {
    language: 'ru',
    storage: 'В хранилище недостаточно места для снимка проекта или экспорта.',
    unavailable: 'Снимок ревизии проекта недоступен.',
    limit: 'Достигнут лимит ресурсов для этой операции.',
  },
  {
    language: 'en',
    storage: 'There is insufficient storage for a project snapshot or export.',
    unavailable: 'The project revision snapshot is unavailable.',
    limit: 'This operation reached its resource limit.',
  },
])('shows history and checkpoint errors in $language by code', ({ language, storage, unavailable, limit }) => {
  vi.stubGlobal('localStorage', { getItem: () => language });
  expect(errorMessage(new ApiError('export_storage_busy', 'Project history exceeds the capacity for automatic checkpoints'))).toBe(storage);
  expect(errorMessage(new ApiError('snapshot_unavailable', 'Immutable snapshot is missing or corrupt'))).toBe(unavailable);
  expect(errorMessage(new ApiError('resource_limit', 'System source exceeds browser limits'))).toBe(limit);
});
