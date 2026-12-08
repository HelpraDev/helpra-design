import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { manifestSchema } from '../../src/contracts/project.schemas.js';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';

const copy = {
  ru: { title: 'Ваши проекты', empty: 'Добавьте первый проект, чтобы начать работу с холстами.' },
  en: { title: 'Your projects', empty: 'Add your first project to start working with canvases.' },
};
const connectedPill = /^(Сервис подключён|Service connected)$/;
const projects = [
  { id: 'demo-app', name: 'Demo App', canvasId: 'canvas-app' },
  { id: 'demo-admin', name: 'Demo Admin', canvasId: 'canvas-admin' },
  { id: 'helpra-design', name: 'Helpra Design', canvasId: 'canvas-landing' },
] as const;

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`Home projects have no connected pill in ${theme}/${language}`, async ({ page }) => {
      const root = await mkdtemp(join(tmpdir(), 'helpra-home-picker-'));
      const service = await createService({ stateDir: join(root, 'state'), controlPort: 0, previewPort: 0, loopbackAutoAuth: true });
      const human = { kind: 'human' as const, trustedLocal: true };
      const heading = page.getByRole('heading', { name: copy[language].title, exact: true });
      const recents = page.locator('.home-recents');

      async function expectProjectHeading() {
        await expect(heading).toBeInViewport({ ratio: 1 });
        await expect(page.getByText(connectedPill)).toHaveCount(0);
        await expect(page.getByLabel(connectedPill)).toHaveCount(0);
      }

      async function addProject(project: typeof projects[number]) {
        const projectRoot = join(root, project.id);
        await createDemoProject(projectRoot);
        const manifestPath = join(projectRoot, 'design.manifest.json');
        const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
        await writeFile(manifestPath, JSON.stringify({ ...manifest, projectId: project.id, name: project.name }));
        const { workingCopyId } = await service.workspace.openProject({ rootPath: projectRoot });
        return workingCopyId;
      }

      try {
        await setCanvasPreferences(page, theme, language);
        await page.goto(service.controlOrigin);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.getByText(copy[language].empty, { exact: true })).toBeVisible();
        await expectProjectHeading();
        await expect(recents).toHaveCount(0);

        const [firstProject, ...otherProjects] = projects;
        const firstCopyId = await addProject(firstProject);
        const firstRow = page.getByRole('button', { name: firstProject.name, exact: true });
        await page.reload();
        await expect(firstRow).toBeVisible();
        await expectProjectHeading();
        await expect(recents).toHaveCount(0);

        const { systemId } = await service.workspace.registerDesignSystem({ rootPath: join(root, firstProject.id, 'design-system') });
        const recentSystem = await service.operations.execute('design_touch_recent', { kind: 'design_system', systemId }, human);
        expect(recentSystem.ok).toBe(true);
        for (const project of [...otherProjects, firstProject]) {
          const workingCopyId = project === firstProject ? firstCopyId : await addProject(project);
          const recent = await service.operations.execute('design_touch_recent', {
            kind: 'canvas', workingCopyId, canvasId: project.canvasId,
          }, human);
          expect(recent.ok).toBe(true);
        }

        await page.reload();
        await expect(recents.getByRole('button')).toHaveCount(4);
        await expectProjectHeading();
        await expect(firstRow).toBeInViewport();
        const [recentBounds, toolbarBounds] = await Promise.all([
          recents.boundingBox(), page.locator('.home-toolbar').boundingBox(),
        ]);
        if (!recentBounds || !toolbarBounds) throw new Error('Missing Home sections');
        expect(toolbarBounds.y - recentBounds.y - recentBounds.height).toBeCloseTo(24, 0);

        const captureDir = process.env.HELPRA_HOME_CAPTURE_DIR;
        if (captureDir) {
          await expect(page.locator('.startup-splash')).toBeHidden();
          await page.screenshot({ path: join(captureDir, `home-${theme}-${language}.png`), animations: 'disabled' });
        }
      } finally {
        await service.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}
