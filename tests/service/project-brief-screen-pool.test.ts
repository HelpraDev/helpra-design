import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { getProjectBrief } from '../../src/brief/project-brief.js';
import { projectBriefInputSchema, projectBriefOutputSchema } from '../../src/contracts/project-brief.js';
import { manifestSchema } from '../../src/contracts/project.js';
import { publicScreenPool } from '../../src/contracts/screen-palette.js';
import { renderScreen, type ScreenPool } from '../../src/contracts/screen-recipe.js';
import { createSkeleton } from '../../src/project/demo.js';
import { createWorkspaceService } from '../../src/project/index.js';

test('brief discovers only the public pool from the requested revision and gives a usable recipe example', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'brief-screen-pool-'));
 const root = path.join(directory, 'project');
 const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 const writeJson = async (file: string, value: unknown) => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), JSON.stringify(value));
 };
 try {
  await createSkeleton(root);
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path.join(root, 'design.manifest.json'), 'utf8')));
  const entrypoint = 'src/overview.html', recipePath = entrypoint + '.screen.json';
  const poolPath = 'components/screen-pool.json';
  const archiveId = 'LegacyRow--archived';
  const shard = createHash('sha256').update(archiveId).digest('hex').slice(0, 2);
  const archive: ScreenPool = { [archiveId]: ['<p>', '</p>'] };
  const recipe = { schemaVersion: 1, body: [{ use: archiveId, slots: [['Saved row']] }] };
  const canvasPath = 'canvases/overview/canvas.json', pagePath = 'canvases/overview/pages/main/page.json';
  const artboardPath = 'canvases/overview/pages/main/artboards/desktop/artboard.json';
  await writeJson('design.manifest.json', { ...manifest, canvases: [canvasPath], extensions: { componentScreens: 1 } });
  await writeJson(canvasPath, { schemaVersion: 1, id: 'overview', name: 'Overview', pagePaths: [pagePath], order: 0 });
  await writeJson(pagePath, { schemaVersion: 1, id: 'main', canvasId: 'overview', name: 'Main', artboardPaths: [artboardPath], order: 0 });
  await writeJson(artboardPath, { schemaVersion: 1, id: 'overview-desktop', pageId: 'main', name: 'Overview Desktop', order: 0,
   position: { x: 0, y: 0 }, viewport: { width: 800, height: 600 }, theme: 'light', scenario: { id: 'default' },
   entrypoint: { kind: 'html', path: entrypoint } });
  await writeJson(poolPath, publicScreenPool);
  await writeJson(`components/archive-pool-${shard}.json`, archive);
  await writeJson(recipePath, recipe);
  await writeFile(path.join(root, entrypoint), renderScreen(recipe, id => archive[id]));
  const { workingCopyId, contentRevision } = await workspace.openProject({ rootPath: root });
  await workspace.ensureSnapshot(workingCopyId, contentRevision);
  const input = projectBriefInputSchema.parse({ workingCopyId, contentRevision });

  const pinnedBrief = projectBriefOutputSchema.parse(await getProjectBrief(workspace, input));
  const composition = pinnedBrief.screenComposition;
  if (composition.mode !== 'component-pool-v1') throw new Error('Expected the public pool mode');
  expect(composition).toMatchObject({ publicPoolPath: poolPath, constantsPath: 'components/screen-constants.json', archiveShardPattern: 'components/archive-pool-XX.json', recipeSuffix: '.screen.json' });
  expect(composition.publicComponents?.map(item => item.id).sort()).toEqual(Object.keys(publicScreenPool).sort());
  expect(composition.publicComponents).toContainEqual({
   id: 'helpra.list-row', label: 'Строка списка',
   slots: [{ label: 'Название', kind: 'text' }, { label: 'Статус или действие', kind: 'components' }],
  });
  expect(pinnedBrief.sampleScreens[0]).toMatchObject({ compositionPath: recipePath, entrypoint: { path: entrypoint } });
  expect(pinnedBrief.designSystem.components).toEqual([]);
  expect(JSON.stringify(pinnedBrief)).not.toContain(archiveId);
  expect(composition.example).toMatchObject({
   operation: 'design_mutate_topology', kind: 'create', entity: 'artboard',
   value: { name: 'Рабочий экран Helpra' },
  });
  expect(renderScreen(composition.example?.value.composition, id => publicScreenPool[id])).toContain('<h1>Главная</h1>');

  const { ['helpra.card']: card, ...remaining } = publicScreenPool;
  expect(card).toBeDefined();
  await writeJson(poolPath, remaining);
  const workingBrief = await getProjectBrief(workspace, projectBriefInputSchema.parse({ workingCopyId }));
  expect(workingBrief.screenComposition).toMatchObject({ publicComponents: expect.not.arrayContaining([expect.objectContaining({ id: 'helpra.card' })]) });
  expect(workingBrief.screenComposition).toMatchObject({ example: { value: { name: 'Обзор' } } });
  expect((await getProjectBrief(workspace, input)).screenComposition).toEqual(composition);
  const compact = await getProjectBrief(workspace, { ...input, includeComponents: false });
  expect(compact.screenComposition).not.toHaveProperty('publicComponents');
  expect(compact.screenComposition).toMatchObject({ mode: 'component-pool-v1', publicPoolPath: poolPath, example: composition.example });
 } finally {
  await workspace.close();
  await rm(directory, { recursive: true, force: true });
 }
});
