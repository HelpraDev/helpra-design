import { expect, it } from 'vitest';
import { readPreviewCacheConfig, previewCacheDefaults } from '../../src/render/preview-cache-config.js';

it('reads bounded integer preview cache limits with safe fallbacks', () => {
 expect(readPreviewCacheConfig({})).toEqual(previewCacheDefaults);
 expect(readPreviewCacheConfig({
  HELPRA_DESIGN_PREVIEW_CACHE_MAX_BYTES: ' 1048576 ',
  HELPRA_DESIGN_PREVIEW_CACHE_MAX_BUILDS: '6',
  HELPRA_DESIGN_PREVIEW_CACHE_KEEP_RECENT: '8',
  HELPRA_DESIGN_PREVIEW_CACHE_GRACE_MS: '600000',
  HELPRA_DESIGN_PREVIEW_CACHE_SWEEP_MS: '120000',
 })).toEqual({ ...previewCacheDefaults, maxBytes: 1048576, maxBuilds: 6, keepRecent: 6, graceMs: 600000, intervalMs: 120000 });
 expect(readPreviewCacheConfig({
  HELPRA_DESIGN_PREVIEW_CACHE_MAX_BYTES: '1e9',
  HELPRA_DESIGN_PREVIEW_CACHE_MAX_BUILDS: '-1',
  HELPRA_DESIGN_PREVIEW_CACHE_KEEP_RECENT: '-1',
  HELPRA_DESIGN_PREVIEW_CACHE_GRACE_MS: '1.5',
  HELPRA_DESIGN_PREVIEW_CACHE_SWEEP_MS: '99999999999999999999',
 })).toEqual(previewCacheDefaults);
 expect(readPreviewCacheConfig({
  HELPRA_DESIGN_PREVIEW_CACHE_KEEP_RECENT: '0', HELPRA_DESIGN_PREVIEW_CACHE_GRACE_MS: '0',
  HELPRA_DESIGN_PREVIEW_CACHE_SWEEP_MS: '1',
 })).toMatchObject({ keepRecent: 0, graceMs: 300000, intervalMs: 60000 });
});
