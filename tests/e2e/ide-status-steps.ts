import { expect, type Page, type TestInfo } from '@playwright/test';
import { captureReview } from '../ui/review-screenshots.js';

export async function openIdeStatus(page: Page, available: string[], selected?: string | null, currentOrca?: string) {
  const trigger = page.getByTestId('ide-status-indicator');
  const popup = page.getByTestId('ide-picker-popover');
  await trigger.click();
  const language = await page.locator('html').getAttribute('lang');
  const canvas = new URL(page.url()).searchParams.has('workingCopyId');
  await expect(popup).toHaveAccessibleName(canvas ? language === 'ru' ? 'Выбор IDE и агента' : 'Choose IDE and agent'
    : language === 'ru' ? 'Активная IDE в этой сессии' : 'Active IDE for this session');
  const group = popup.getByRole('radiogroup', { name: canvas ? language === 'ru' ? 'Агенты' : 'Agents' : language === 'ru' ? 'Выбрать IDE' : 'Select IDE', exact: true });
  const current = group.locator('.current-agent-choice');
  await expect(current).toHaveCount(currentOrca === undefined ? 0 : 1);
  if (currentOrca !== undefined) {
    const label = language === 'ru' ? 'Текущий' : 'Current';
    await expect(current).toHaveAccessibleName(currentOrca ? label + ' · ' + currentOrca : label);
    await expect(current).toHaveAttribute('aria-checked', 'false');
  }
  const radios = group.getByRole('radio').and(group.locator('button:not(.current-agent-choice)'));
  await expect(radios).toHaveCount(available.length, { timeout: 20_000 });
  if (available.length) {
    await expect(group).toBeVisible();
    await expect(radios).toHaveText(available);
    const checked = radios.and(group.getByRole('radio', { checked: true }));
    if (selected === null) await expect(checked).toHaveCount(0);
    else {
      await expect(checked).toHaveText(selected ?? available[0] ?? '');
      await expect(checked.locator('svg')).toHaveCount(1);
    }
    await expect(radios.locator('svg')).toHaveCount(selected === null ? 0 : 1);
  } else {
    await expect(popup.getByText(language === 'ru' ? 'Активные IDE не найдены' : 'No active IDEs detected', { exact: true })).toBeVisible();
  }
  if (available.length) await expect(trigger).toHaveAttribute('data-ide-status', 'detected');
  await expect(popup).toHaveCSS('border-width', '0px');
  return popup;
}

export async function verifyIdeStatusThemes(page: Page, info: TestInfo, mode: 'local' | 'external', home: string, canvas: string, selected: string) {
  const orca = mode === 'local' ? 'Orca · Demo agent' : 'Orca · Local review chat';
  const t3 = 'T3 Code · Design review';
  for (const theme of ['dark', 'light']) {
    for (const language of ['ru', 'en']) {
      await page.evaluate(({ theme, language }) => {
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      for (const [surface, url] of [['home', home], ['canvas', canvas]] as const) {
        await page.goto(url);
        await expect(page.locator('html')).toHaveAttribute('lang', language);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const camera = page.locator('.canvas-space');
        if (surface === 'canvas') await expect(page.locator('article.artboard.active iframe')).toBeVisible();
        const before = surface === 'canvas' ? await camera.getAttribute('style') : null;
        const popup = surface === 'canvas'
          ? await openIdeStatus(page, [orca, t3], selected === 'Orca' ? orca : t3, mode === 'local' ? 'Demo agent' : undefined)
          : await openIdeStatus(page, ['Orca', 'T3 Code'], selected);
        await expect(popup).toHaveCSS('background-color', theme === 'dark' ? 'rgb(42, 42, 42)' : 'rgb(252, 251, 249)');
        expect(await popup.evaluate((element, surface) => {
          const sample = document.createElement('div');
          sample.style.boxShadow = surface === 'canvas' ? 'var(--shadow-lift)' : 'var(--shadow-overlay)';
          document.body.append(sample);
          const matches = getComputedStyle(element).boxShadow === getComputedStyle(sample).boxShadow;
          sample.remove();
          return matches;
        }, surface)).toBe(true);
        await captureReview(page, info, `ide-${mode}-${surface}-${theme}-${language}.png`);
        await page.keyboard.press('Escape');
        await expect(popup).toBeHidden();
        await expect(page.getByTestId('ide-status-indicator')).toBeFocused();
        if (before !== null) await expect(camera).toHaveAttribute('style', before);
      }
    }
  }
}
