import { afterEach, expect, it, vi } from 'vitest';
import { RenderTokenCache } from '../../src/render/inputs.js';
import * as tokens from '../../src/system/tokens.js';
import { system, tokenFiles } from '../system/fixtures.js';

afterEach(() => vi.restoreAllMocks());

it('reuses small builds without sharing mutable catalog entries', () => {
 const compile = vi.spyOn(tokens, 'compileDesignTokens');
 const cache = new RenderTokenCache();
 const files = tokenFiles();
 const first = cache.compile(system, files);
 if (!first.light) throw new Error('Expected a light token build');
 first.light.catalog.length = 0;
 expect(cache.compile(system, files).light?.catalog.length).toBeGreaterThan(0);
 expect(compile).toHaveBeenCalledOnce();
});

it('does not retain a build whose CSS and catalog expand beyond the cache limit', () => {
 const compile = vi.spyOn(tokens, 'compileDesignTokens');
 const cache = new RenderTokenCache();
 const foundation = JSON.stringify({ foundation: {
  color: { ink: { $type: 'color', $value: { colorSpace: 'srgb', components: [0, 0, 0] } } },
  space: { control: { $type: 'dimension', $value: { value: 12, unit: 'px' } } },
  font: {
   $type: 'fontFamily',
   body: { $value: 'А'.repeat(4000) },
   ...Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`alias${i}`, { $value: '{foundation.font.body}' }])),
  },
 } });
 const files = { ...tokenFiles(), [system.tokens.foundation]: foundation };
 const limit = 512 * 1024;
 expect(Buffer.byteLength(foundation)).toBeLessThan(limit);
 const build = cache.compile(system, files);
 expect(build.passed).toBe(true);
 expect(Buffer.byteLength(build.light?.css ?? '') + Buffer.byteLength(build.dark?.css ?? '')).toBeLessThan(limit);
 expect(Buffer.byteLength(JSON.stringify(build))).toBeGreaterThan(limit);
 expect(cache.compile(system, files)).toEqual(build);
 expect(compile).toHaveBeenCalledTimes(2);
});
