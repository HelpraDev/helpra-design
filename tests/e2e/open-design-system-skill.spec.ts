import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { MAX_DOCUMENT_BYTES } from '../../src/contracts/design-system-skill.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { admin } from '../fixtures/external-network.js';
import { createService } from '../../src/service/index.js';

const markdown = [
  '---', '# Maintainer notes', 'metadata:', '  author: Helpra', '  topics:', '    - tokens', '    - components', '---', '',
  '# Helpra Design Craft', '', '## Порядок работы', '',
  '1. Прочитайте [обзор](#overview) и [канон владельца](rules/owner-canon.md). Откройте ближайший утверждённый экран в обеих темах.',
  '2. Переиспользуйте готовые [компоненты](./components/) из `@helpra/ui` и [токены системы](#tokens).',
  '3. Проверьте макет в Helpra Design через MCP и передайте на ревью макеты обеих тем.', '',
  '## Обязательные правила', '',
  '- Собирайте состояния на токенах ДС. Сверяйте [типографику](#typography) и [ассеты](#assets).',
  '- Отделяйте поверхности тоном и `var(--shadow-lift)`. Сохраняйте геометрию при наведении и нажатии.',
  '- Проверьте фокус, действия и длинные области прокрутки.', '',
  '## Чек-лист приёмки', '',
  '1. Проверьте тёмную и светлую темы. Снимите ключевые состояния.',
  '2. Запустите `design_validate` для затронутых артбордов.',
].join('\n');

test.use({ viewport: { width: 1440, height: 810 }, deviceScaleFactor: 2, reducedMotion: 'reduce' });

test('reads the last topic as an Overview document in both themes and supports deep links', async ({ page }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'open-design-skill-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root, controlPort: 0, previewPort: 0 });
  try {
    const created = await service.operations.execute('design_create_design_system', { name: 'Helpra DS', slug: 'system-helpra' },
      { kind: 'agent', trustedLocal: false });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const system = service.workspace.designSystemRoot('system-helpra');
    await writeFile(path.join(system, 'rules/owner-canon.md'), '# Канон владельца\n\nОбщие правила тонов.');
    const file = path.join(system, 'SKILL.md');
    await writeFile(file, markdown);
    await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'ru'));
    await page.goto(service.controlOrigin + '/?systemId=system-helpra#sec-skill');
    const topic = page.locator('#sec-skill');
    const topics = page.locator('#ds-nav [data-section-target]');
    await expect(topic.getByRole('heading', { name: 'Helpra Design Craft' })).toBeInViewport();
    await expect(topics.last()).toHaveText('Скилл');
    await expect(topics.nth(-2)).toHaveText('Ассеты');
    await expect(topics.last()).toHaveAttribute('aria-current', 'location');
    await expect(topic.locator('.system-markdown')).toBeVisible();
    await expect(topic.getByText('Maintainer notes')).toHaveCount(0);
    await expect(topic.getByText('author: Helpra')).toHaveCount(0);
    await expect(topic.getByText('SKILL.md')).toHaveCount(0);
    await expect(topic.getByRole('button')).toHaveCount(0);
    await expect(topic).toHaveCSS('border-top-width', '0px');
    const header = page.locator('.ds-shell-header');
    await expect(header).toHaveCSS('box-shadow', 'none');
    await expect(page.locator('.ds-feed')).toHaveCSS('scrollbar-gutter', 'stable both-edges');
    const captureDir = process.env.HELPRA_DS_SKILL_CAPTURE_DIR;
    for (const theme of ['dark', 'light'] as const) {
      await page.locator('html').evaluate((el, value) => { el.dataset.theme = value; }, theme);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: path.join(captureDir, `item-1827-live-${theme}.png`), animations: 'disabled' });
      }
    }

    await topic.getByRole('link', { name: 'токены системы' }).click();
    await expect(page).toHaveURL(/#sec-colors$/);
    await expect(page.locator('#ds-nav [aria-current]')).toHaveText('Цвета');
    await page.goBack();
    await expect(topic.getByRole('heading', { name: 'Helpra Design Craft' })).toBeInViewport();
    await topic.getByRole('link', { name: 'канон владельца' }).click();
    await expect(page.getByRole('heading', { name: 'Канон владельца' })).toBeInViewport();
    await topics.last().click();
    await expect(topic.getByRole('heading', { name: 'Helpra Design Craft' })).toBeInViewport();

    await page.evaluate(() => {
      localStorage.setItem('helpra.ui.language', 'en');
      window.dispatchEvent(new Event('storage'));
    });
    await expect(topics.last()).toHaveText('Skill');
    await expect(topics.nth(-2)).toHaveText('Assets');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.ds-topics-bar button').click();
    const visibleItems = page.locator('#ds-nav').getByRole('button');
    await expect(page.locator('#ds-nav .ds-mobile-document').getByText('Канон владельца')).toBeVisible();
    await expect(visibleItems.nth(-2)).toHaveText('Assets');
    await expect(visibleItems.last()).toHaveText('Skill');
    await page.setViewportSize({ width: 1440, height: 810 });

    await rm(file);
    await page.reload();
    await expect(topic).toHaveText('У этой дизайн-системы пока нет файла правил.');
    await expect(topic).toBeInViewport();
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});


async function checkSkillSizeBoundary(page: Page, url: string, systemRoot: string, external: boolean) {
  const readme = '# Design system overview\n\nOverview content stays available.';
  const start = '# Design system skill\n\nReview the rules.\n\n';
  const exact = start.padEnd(MAX_DOCUMENT_BYTES, ' ');
  const filename = path.join(systemRoot, 'SKILL.md');
  await writeFile(path.join(systemRoot, 'README.md'), readme);
  await writeFile(filename, exact);
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  const skill = page.locator('#sec-skill');
  const overview = page.locator('#sec-overview');
  const atLimit = external ? page.waitForResponse(response =>
    new URL(response.url()).searchParams.get('docPath') === 'SKILL.md') : undefined;
  await page.goto(url + '#sec-skill');
  if (atLimit) expect((await atLimit).status()).toBe(200);
  await expect(skill.getByText('Review the rules.')).toBeVisible();
  await expect(overview.getByText('Overview content stays available.')).toBeVisible();

  await writeFile(filename, exact + ' ');
  await page.reload();
  await expect(skill.getByRole('alert')).toHaveText('This document exceeds 256 KiB.');
  await expect(skill.getByText('Loading…')).toHaveCount(0);
  await expect(overview.getByText('Overview content stays available.')).toBeVisible();
  await expect(overview.getByRole('alert')).toHaveCount(0);

  if (external) {
    await writeFile(filename, exact);
    const isSelectedSkill = (url: URL) => url.searchParams.get('docPath') === 'SKILL.md';
    await page.route(isSelectedSkill, async route => {
      await writeFile(filename, exact + ' ');
      await route.continue();
    }, { times: 1 });
    const response = page.waitForResponse(candidate => isSelectedSkill(new URL(candidate.url())));
    await page.reload();
    expect((await response).status()).toBe(429);
    await expect(skill.getByRole('alert')).toHaveText('This document exceeds 256 KiB.');
    await expect(skill.getByText('Loading…')).toHaveCount(0);
    await expect(overview.getByRole('alert')).toHaveCount(0);
  }
}

test('local reader isolates the oversized skill from Overview', async ({ page }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'local-skill-bounds-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root, controlPort: 0, previewPort: 0 });
  try {
    const created = await service.operations.execute('design_create_design_system', { name: 'Bounded DS' },
      { kind: 'agent', trustedLocal: false });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const { systemId } = created.data;
    await checkSkillSizeBoundary(page, service.controlOrigin + '/?' + new URLSearchParams({ systemId }),
      service.workspace.designSystemRoot(systemId), false);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('External reader loads the exact limit and isolates the oversized skill from Overview', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fixture.session('admin');
    const { systemId } = await fixture.success('design_create_design_system', { name: 'Bounded DS' }, headers);
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage();
      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      await checkSkillSizeBoundary(page, fixture.controlOrigin + '/?' + new URLSearchParams({ systemId }),
        fixture.editor.workspace.designSystemRoot(systemId), true);
    } finally {
      await browser.close();
    }
  } finally {
    await fixture.close();
  }
});
