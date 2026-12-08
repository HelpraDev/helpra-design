import { mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { FileCache } from '../../src/project/file-cache.js';
import { CAPTURE_CSS_BUDGET } from '../../src/render/capture-css-budget.js';
import { linkedStyleSources } from '../../src/render/preview.js';

test('opaque preview transports plain paint and layer stylesheets within the CSS budget', async () => {
 const root = await mkdtemp(join(await realpath(tmpdir()), 'preview-css-'));
 const cache = new FileCache();
 try {
  const layers = '@layer override, quota;';
  const emptyLayer = '@layer reset {}';
  const paint = '#glyph .paint { fill: rgb(67 161 219) }';
  const files = ['layers.css', 'paint.css', 'oversized.css', 'empty.css', 'base.css', 'layout.css', 'theme.css', 'beyond.css', 'quota.css'];
  const filler = ' '.repeat(CAPTURE_CSS_BUDGET.fileBytes);
  await Promise.all([
   writeFile(join(root, 'layers.css'), layers),
   writeFile(join(root, 'paint.css'), paint),
   writeFile(join(root, 'empty.css'), emptyLayer),
   writeFile(join(root, 'quota.css'), 'progress::-webkit-progress-value { background: copper }'),
   ...['base.css', 'layout.css', 'theme.css'].map(file => writeFile(join(root, file), filler)),
   writeFile(join(root, 'beyond.css'), '@layer beyond;' + ' '.repeat(CAPTURE_CSS_BUDGET.fileBytes - '@layer beyond;'.length)),
   writeFile(join(root, 'oversized.css'), '@layer oversized;').then(() =>
    truncate(join(root, 'oversized.css'), CAPTURE_CSS_BUDGET.fileBytes + 1)),
  ]);
  const path = '/scoped/renders/render-test/';
  expect(await linkedStyleSources({ root, files }, 'render-test', cache, '/scoped')).toEqual({
   [path + 'layers.css']: layers,
   [path + 'paint.css']: paint,
   [path + 'empty.css']: emptyLayer,
   [path + 'quota.css']: 'progress::-webkit-progress-value { background: copper }',
  });
 } finally {
  cache.close();
  await rm(root, { recursive: true, force: true });
 }
});
