import { chromium, type Browser } from '@playwright/test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectLocalDependencies } from '../../src/project/dependencies.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { createDesignService } from '../../src/system/service.js';
import { buildPreview } from '../../src/render/build.js';
import { collectRenderClosure } from '../../src/render/inputs.js';
import { buildFixture } from './build-fixture.js';
import { renderHarness } from './harness.js';

const entry = 'src/client.tsx';
const barrel = 'components/index.ts';
const nativeComponents = 'templates/native-components/components';

describe('saved native library and editor icons', () => {
 let h: Awaited<ReturnType<typeof renderHarness>>;
 let browser: Browser;
 beforeAll(async () => {
  h = await renderHarness(async root => {
   await cp(nativeComponents, path.join(root, 'components'), { recursive: true });
   await mkdir(path.join(root, 'design-system/components'));
   await cp('design-system/helpra/components/bundle.css', path.join(root, 'design-system/components/bundle.css'));
   await writeFile(path.join(root, 'design-system/tokens.css'), ':root { color-scheme: light dark }');
   for (const name of ['lucide-react', '@helpra/ui', 'react']) {
    const shadow = path.join(root, 'node_modules', name);
    await mkdir(shadow, { recursive: true });
    await writeFile(path.join(shadow, 'package.json'), JSON.stringify({ name, main: 'index.js' }));
    await writeFile(path.join(shadow, 'index.js'), 'throw new Error("Project package was loaded")');
   }
   await writeFile(path.join(root, entry), [
    'import { CircleCheck } from "lucide-react";',
    'import { Select } from "@helpra/ui";',
    'export default function Example() { return <main><CircleCheck/><Select label="Format"><option>Text</option></Select></main> }',
   ].join('\n'));
  });
  await h.workspace.ensureSnapshot(h.project.workingCopyId, h.project.contentRevision);
  // Both builds must still use the saved barrel and its transitive component source.
  await writeFile(path.join(h.root, barrel), 'export {};');
  browser = await chromium.launch();
 }, 30000);
 afterAll(async () => { await browser?.close(); await h?.close(); });

 it.each(['light', 'dark'] as const)('renders real inline icons and native controls offline in %s', async theme => {
  const { workingCopyId, contentRevision } = h.project;
  const record = await h.renderer.render({ workingCopyId, contentRevision, artboardId: 'artboard-app-desktop', theme });
  expect(record.status, JSON.stringify(record.diagnostics)).toBe('ready');
  expect(new URL(record.previewUrl!).origin).toBe(h.previewOrigin);
  expect(h.previewOrigin).not.toBe(h.controlOrigin);
  const page = await browser.newPage();
  try {
   const external: string[] = [];
   const errors: string[] = [];
   page.on('pageerror', error => errors.push(error.message));
   page.on('request', request => { if (new URL(request.url()).origin !== h.previewOrigin) external.push(request.url()); });
   const response = await page.goto(record.previewUrl!, { waitUntil: 'networkidle' });
   expect(response?.headers()['content-security-policy']).toContain("connect-src 'none'");
   expect(await page.locator('html').getAttribute('data-theme')).toBe(theme);
   expect(await page.getByRole('combobox', { name: 'Format' }).inputValue()).toBe('Text');
   for (const icon of ['circle-check', 'chevron-down']) {
    expect(await page.locator('svg.lucide-' + icon + ' > path').count()).toBeGreaterThan(0);
   }
   expect(errors).toEqual([]);
   expect(external).toEqual([]);
  } finally { await page.close(); }
 });

 it('collects the exact barrel and transitive saved members without project packages', async () => {
  const reader = await h.workspace.openSnapshot(h.project.workingCopyId, h.project.contentRevision);
  const closure = await collectRenderClosure(reader, [entry]);
  for (const file of [barrel, 'components/select/Select.tsx', 'components/field-message.tsx', 'components/styles.css', 'design-system/components/bundle.css']) {
   expect(closure.has(file)).toBe(true);
  }
  expect(reader.record.files.some(file => file.path.split('/').includes('node_modules'))).toBe(false);
  const root = await mkdtemp(path.join(tmpdir(), 'library-members-'));
  try {
   await mkdir(path.join(root, 'components'));
   await writeFile(path.join(root, 'consumer.tsx'), "import { Button } from '@helpra/ui';");
   await writeFile(path.join(root, barrel), "export { Button } from './Button';");
   await writeFile(path.join(root, 'components/Button.tsx'), "import './style.css';");
   await writeFile(path.join(root, 'components/style.css'), '');
   expect(await collectLocalDependencies(root, ['consumer.tsx'])).toEqual(['components/Button.tsx', 'components/index.ts', 'components/style.css', 'consumer.tsx']);
   // An existing project can still use its ordinary index module by relative path.
   await writeFile(path.join(root, 'consumer.tsx'), "import { Button } from './components/index';");
   await writeFile(path.join(root, barrel), 'export const Button = () => null;');
   expect(await collectLocalDependencies(root, ['consumer.tsx'])).toEqual([barrel, 'consumer.tsx']);
   await writeFile(path.join(root, 'consumer.tsx'), "import { Button } from '@helpra/ui/private';");
   await expect(collectLocalDependencies(root, ['consumer.tsx'])).rejects.toMatchObject({ code: 'unresolved_dependency' });
  } finally { await rm(root, { recursive: true, force: true }); }
 });
 it('rechecks saved native source bytes before reusing a ready render', async () => {
  const { workingCopyId, contentRevision } = h.project;
  const file = path.join(h.root, historyPrefix(contentRevision), 'files/components/select/Select.tsx');
  const original = await readFile(file);
  try {
   await writeFile(file, 'export const Select = () => null');
   const record = await h.renderer.render({ workingCopyId, contentRevision, artboardId: 'artboard-app-desktop', theme: 'dark' });
   expect(record.status).not.toBe('ready');
   expect(record.diagnostics).toContainEqual(expect.objectContaining({ code: 'snapshot_unavailable' }));
  } finally { await writeFile(file, original); }
 });
});

it('opens, validates and renders a component with a helper outside the component directory', async () => {
 const h = await renderHarness(async root => {
  const source = path.join(root, 'components/icon-button/IconButton.tsx');
  await mkdir(path.join(root, 'helpers'));
  await writeFile(path.join(root, 'helpers/action.ts'), 'export const label = "From project helper"');
  const original = await readFile(source, 'utf8');
  await writeFile(source, "import { label } from '../../helpers/action';\n" + original.replace('Create project</Button>', '{label}</Button>'));
 });
 try {
  const { workingCopyId, contentRevision } = h.project;
  const validation = await createDesignService(h.workspace).validate({ workingCopyId, contentRevision });
  expect(validation.passed).toBe(true);
  expect(validation.checks.filter(check => ['imports', 'components'].includes(check.name)).map(check => check.status)).toEqual(['passed', 'passed']);
  const record = await h.renderer.render({ workingCopyId, contentRevision, artboardId: 'artboard-app-desktop' });
  expect(record.status, JSON.stringify(record.diagnostics)).toBe('ready');
  const browser = await chromium.launch();
  try {
   const page = await browser.newPage();
   await page.goto(record.previewUrl!);
   await page.getByRole('button', { name: 'From project helper' }).waitFor();
  } finally { await browser.close(); }
 } finally { await h.close(); }
});

describe('controlled build boundaries', () => {
 it.each([
  'lucide-react/dist/esm/lucide-react.js', 'lucide-react/icons/menu', '@helpra/ui/button', '@helpra/ui/../Button',
  'unlisted-package', 'lucide-react?raw', '%40helpra/ui',
 ])('rejects the unlisted module %s', async specifier => {
  const dir = await mkdtemp(path.join(tmpdir(), 'closed-library-'));
  try {
   const input = buildFixture(dir, { 'index.html': '<script type="module" src="./entry.ts"></script>', 'entry.ts': 'import ' + JSON.stringify(specifier) });
   await expect(buildPreview(input)).rejects.toMatchObject({ code: 'unresolved_dependency' });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it.each([
  ['../../outside', 'path_outside_root'], ['../node_modules/unlisted/index.js', 'path_outside_root'], ['unlisted', 'unresolved_dependency'],
 ])('rejects a component helper outside allowed project inputs (%s)', async (specifier, code) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'component-import-'));
  try {
   const input = buildFixture(dir, { 'index.html': '<script type="module" src="./components/entry.ts"></script>', 'components/entry.ts': 'import ' + JSON.stringify(specifier) });
   await expect(buildPreview(input)).rejects.toMatchObject({ code });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it.each([
  [{ [barrel]: "export { Button from './Button'", 'components/Button.ts': 'export const Button = 1' }, 'invalid_input'],
  [{ 'components/index.tsx': 'export {}' }, 'missing_reference'],
  [{ [barrel]: "export * from './Button'", 'components/Button.ts': 'export const Button = 1' }, 'unresolved_dependency'],
  [{ [barrel]: "export { Button } from '../outside'" }, 'path_outside_root'],
  [{ [barrel]: "export { Button } from './Button'", 'components/Button.ts': "export { Button } from '../outside'" }, 'path_outside_root'],
  [{ [barrel]: "export { Button } from './Button'" }, 'missing_reference'],
 ] as [Record<string, string>, string][])('requires explicit contained re-exports from the exact saved barrel (%j)', async (files, code) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'closed-library-'));
  try {
   const input = buildFixture(dir, { 'index.html': '<script type="module">import { Button } from "@helpra/ui"</script>', 'outside.ts': 'export const Button = 1', ...files });
   await expect(buildPreview(input)).rejects.toMatchObject({ code });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
});
