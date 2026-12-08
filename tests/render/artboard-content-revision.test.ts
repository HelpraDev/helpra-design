import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { prepareRenderInputs, readRenderSelection } from '../../src/render/inputs.js';
import { helpraTokenFiles } from '../../src/project/demo-design.js';
import { renderHarness } from './harness.js';

const desktop = 'artboard-landing-desktop';
const mobile = 'artboard-landing-mobile';
const darkTokens = 'design-system/tokens/semantic.dark.tokens.json';

test('only the artboards that use a changed input get a different content digest', async () => {
 const harness = await renderHarness(async root => {
  await Promise.all([
   writeFile(join(root, 'src/landing.html'), '<link rel="stylesheet" href="./shared.css"><h1>Desktop</h1>'),
   writeFile(join(root, 'src/mobile.html'), '<link rel="stylesheet" href="./shared.css"><h1>Mobile</h1>'),
   writeFile(join(root, 'src/shared.css'), '@import "./typography.css";'),
   writeFile(join(root, 'src/typography.css'), 'h1 { font-weight: 500 }'),
   writeFile(join(root, 'canvases/landing/pages/main/artboards/mobile/artboard.json'), JSON.stringify({
    schemaVersion: 1, id: mobile, pageId: 'page-landing', name: 'Mobile', order: 1,
    position: { x: 1200, y: 0 }, viewport: { width: 390, height: 844 }, theme: 'light',
    entrypoint: { kind: 'html', path: 'src/mobile.html' }, scenario: { id: 'default' },
   })),
  ]);
 });
 try {
  const { workspace, project: { workingCopyId }, root } = harness;
  const digests = async () => {
   const { contentRevision } = await workspace.revision(workingCopyId);
   const reader = await workspace.openSnapshot(workingCopyId, contentRevision);
   const frames = await Promise.all([desktop, mobile].map(id => readRenderSelection(reader, id)));
   const [first, second] = await Promise.all(frames.map(selection => prepareRenderInputs(reader, selection, 'light')));
   const dark = await prepareRenderInputs(reader, await readRenderSelection(reader, desktop), 'dark');
   expect(first?.dependencies).toContain('src/typography.css');
   return { revision: contentRevision, a: first?.dependencyDigest, b: second?.dependencyDigest, dark: dark.dependencyDigest };
  };
  const before = await digests();
  await writeFile(join(root, 'src/landing.html'), '<link rel="stylesheet" href="./shared.css"><h1>Updated desktop</h1>');
  const edited = await digests();
  expect(edited.revision).not.toBe(before.revision);
  expect(edited.a).not.toBe(before.a);
  expect(edited.b).toBe(before.b);

  await writeFile(join(root, 'src/typography.css'), 'h1 { font-weight: 600 }');
  const shared = await digests();
  expect(shared.a).not.toBe(edited.a);
  expect(shared.b).not.toBe(edited.b);

  const tokenSource = JSON.stringify(helpraTokenFiles[darkTokens]);
  expect(tokenSource).toContain('{foundation.color.dark.bg}');
  await writeFile(join(root, darkTokens), tokenSource.replace('{foundation.color.dark.bg}', '{foundation.color.dark.panel}'));
  const themeEdited = await digests();
  expect(themeEdited.dark).not.toBe(shared.dark);
  expect(themeEdited.a).toBe(shared.a);
  expect(themeEdited.b).toBe(shared.b);
 } finally { await harness.close(); }
});
