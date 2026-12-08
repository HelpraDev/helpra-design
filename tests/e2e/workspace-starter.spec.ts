import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { captureRefSchema, renderRecordSchema } from '../../src/contracts/render.js';
import { publicScreenPool, screenPalettePool } from '../../src/contracts/screen-palette.js';
import { baseScreenPaletteCssTemplate } from '../../src/contracts/screen-palette-styles.js';
import type { ScreenPool } from '../../src/contracts/screen-recipe.js';
import { nativeWorkspaceParts } from '../../src/contracts/screen-workspace-palette.js';
import { nativeWorkspaceScreenCss } from '../../src/contracts/screen-workspace-styles.js';
import { workspaceScreen } from '../../src/contracts/screen-workspace-template.js';
import { getTopology } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { publicScreenPoolPath } from '../../src/project/screen-definitions.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { applySchema } from './schemas.js';

async function authorStarter(design: DesignScenario, pool?: ScreenPool) {
  const rootPath = join(design.root, 'workspace-starter');
  let project = await design.workspace.openProject({ rootPath, create: true });
  if (pool) {
    await writeFile(join(rootPath, publicScreenPoolPath), JSON.stringify(pool));
    project = await design.workspace.getProject(project.workingCopyId);
  }
  const topology = await getTopology(design.workspace, project.workingCopyId);
  const parentId = topology.pages[0]?.value.id;
  const starter = workspaceScreen(Object.keys(pool ?? publicScreenPool));
  if (!parentId || !starter) throw new Error('Missing workspace starter inputs');
  await design.client.operation('design_mutate_topology', {
    kind: 'create', entity: 'artboard', parentId, workingCopyId: project.workingCopyId,
    operationId: randomUUID(), expectedRevision: project.contentRevision,
    value: { name: 'Рабочий экран Helpra', composition: { schemaVersion: 1, body: [starter] } },
  }, applySchema);
  const saved = await getTopology(design.workspace, project.workingCopyId);
  const artboard = saved.artboards.find(item => item.value.name === 'Рабочий экран Helpra')?.value;
  if (!artboard) throw new Error('Missing authored workspace artboard');
  return { rootPath, artboard, request: { workingCopyId: project.workingCopyId, artboardId: artboard.id } };
}

test('authored workspace starter supports keyboard selection and reproducible capture', async ({ design, page }) => {
  const { request } = await authorStarter(design);
  const render = await design.client.operation('design_render', request, renderRecordSchema);
  expect(render.status, JSON.stringify(render.diagnostics)).toBe('ready');
  if (!render.previewUrl) throw new Error('Missing preview URL');
  await page.goto(render.previewUrl);
  const picker = page.locator('.hd-screen-workspace-selector');
  const summary = picker.locator('summary');
  const main = picker.getByRole('radio', { name: 'Основное пространство' });
  const store = picker.getByRole('radio', { name: 'Интернет-магазин' });
  await expect(summary).toHaveText('Основное пространство');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(main).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(main).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(store).toBeChecked();
  await page.keyboard.press('Shift+Tab');
  await expect(summary).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(picker).not.toHaveAttribute('open');
  await expect(summary).toHaveText('Интернет-магазин');
  await expect(page.locator('select, label[title]')).toHaveCount(0);
  const capture = await design.client.operation('design_screenshot_artboard', request, captureRefSchema);
  expect(capture.warnings.map(warning => warning.code)).not.toContain('scenario_readiness_unverified');
  expect(capture.reproducible).toBe(true);
});

test('a reopened native-selector starter retains reproducible capture', async ({ design }) => {
  const { rootPath, artboard } = await authorStarter(design, {
    ...screenPalettePool(baseScreenPaletteCssTemplate + nativeWorkspaceScreenCss),
    ...nativeWorkspaceParts,
  });
  const html = await readFile(join(rootPath, artboard.entrypoint.path));
  // Exact HTML from the saved starter authored by the pre-fix renderer on the base.
  expect(hashBytes(html)).toBe('sha256:edef4eff53a63344694159d27374ca4ac7374cf702db59107b504afda7c3d511');
  await design.restart();
  const project = await design.workspace.openProject({ rootPath });
  const capture = await design.client.operation('design_screenshot_artboard', {
    workingCopyId: project.workingCopyId, artboardId: artboard.id,
  }, captureRefSchema);
  expect(capture.warnings.map(warning => warning.code)).not.toContain('scenario_readiness_unverified');
  expect(capture.reproducible).toBe(true);
});

test('a locally scripted workspace composition does not gain standard capture readiness', async ({ design }) => {
  const [start, end] = publicScreenPool['helpra.workspace-selector'] ?? [];
  if (!start || !end) throw new Error('Missing workspace selector');
  const { request } = await authorStarter(design, {
    ...publicScreenPool,
    'helpra.workspace-selector': [start, `${end}<script>document.body.dataset.customWorkspace = 'true';</script>`],
  });
  const capture = await design.client.operation('design_screenshot_artboard', request, captureRefSchema);
  expect(capture.reproducible).toBe(false);
  expect(capture.warnings.map(warning => warning.code)).toContain('scenario_readiness_unverified');
});
