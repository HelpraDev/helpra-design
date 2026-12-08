const minute = 60_000;
const giB = 1024 ** 3;

export interface PreviewCacheConfig {
 maxBytes: number;
 maxBuilds: number;
 keepRecent: number;
 graceMs: number;
 intervalMs: number;
 buildDebounceMs: number;
}

export const previewCacheDefaults: Readonly<PreviewCacheConfig> = {
 maxBytes: 1.5 * giB,
 maxBuilds: 2048,
 keepRecent: 64,
 graceMs: 15 * minute,
 intervalMs: 15 * minute,
 buildDebounceMs: 30_000,
};

/** Timers and limits accept decimal integers only. Keep enough grace for issued preview links. */
export function readPreviewCacheConfig(env: NodeJS.ProcessEnv = process.env): PreviewCacheConfig {
 const read = (key: string, fallback: number, min: number, max: number): number => {
  const raw = env['HELPRA_DESIGN_PREVIEW_CACHE_' + key]?.trim();
  const value = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
 };
 const defaults = previewCacheDefaults;
 const maxBuilds = read('MAX_BUILDS', defaults.maxBuilds, 1, 100_000);
 return {
  maxBytes: read('MAX_BYTES', defaults.maxBytes, 1, 1024 * giB),
  maxBuilds,
  keepRecent: Math.min(maxBuilds, read('KEEP_RECENT', defaults.keepRecent, 0, 100_000)),
  graceMs: read('GRACE_MS', defaults.graceMs, 5 * minute, 7 * 24 * 60 * minute),
  intervalMs: read('SWEEP_MS', defaults.intervalMs, minute, 24 * 60 * minute),
  buildDebounceMs: read('BUILD_DEBOUNCE_MS', defaults.buildDebounceMs, 1000, 15 * minute),
 };
}
