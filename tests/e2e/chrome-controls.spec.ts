import { test, expect } from './fixture.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

for (const theme of ['dark', 'light'] as const) {
  test(`Home project disclosure preserves horizontal geometry in ${theme}`, async ({ page, design }) => {
    await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1240, height: 1000 });
    await page.goto(design.controlOrigin);

    const main = page.locator('.home-main');
    const project = page.locator('.project-row-trigger').first();
    const disclosure = page.locator('.project-chevron').first();
    const language = page.locator('.language-trigger');
    const languageChevron = language.locator('.chooser-chevron');
    const copper = theme === 'dark' ? 'rgb(211, 109, 87)' : 'rgb(201, 116, 84)';
    const down = 'matrix(0, 1, -1, 0, 0, 0)';
    await expect(project).toHaveAttribute('aria-expanded', 'false');
    const muted = await disclosure.evaluate(node => getComputedStyle(node).getPropertyValue('--text-muted').trim());
    const expectedMuted = muted.slice(1).match(/../g)?.map(channel => Number.parseInt(channel, 16));
    await expect(disclosure).toHaveCSS('color', `rgb(${expectedMuted?.join(', ')})`);
    await expect(disclosure).toHaveCSS('rotate', 'none');
    expect(await disclosure.evaluate(node => Number.parseFloat(getComputedStyle(node).transitionDuration))).toBeGreaterThan(0);

    await expect(languageChevron).toHaveCSS('color', copper);
    await expect(languageChevron).toHaveCSS('transform', down);
    await language.click();
    await expect(language).toHaveAttribute('aria-expanded', 'true');
    await expectCompactPopup(page.locator('.language-menu'), theme);
    await expect(languageChevron).toHaveCSS('transform', down);
    await expect(languageChevron).toHaveCSS('color', copper);
    await page.keyboard.press('Escape');

    // Make the scrollbar appear only when the real project expands.
    const minHeight = await main.evaluate(node => {
      node.style.height = 'min-content';
      const minimum = node.scrollHeight;
      node.style.removeProperty('height');
      return Math.round(node.getBoundingClientRect().top) + minimum + 2;
    });
    await page.setViewportSize({ width: 1240, height: minHeight });
    const overflow = () => main.evaluate(node => node.scrollHeight - node.clientHeight);
    await expect.poll(overflow).toBe(0);
    await expect(main).toHaveCSS('scrollbar-gutter', 'stable both-edges');
    const geometry = () => page.locator('.home-main, .home-heading, .project-row-bar, .project-row-name').evaluateAll(nodes =>
      nodes.map(node => {
        const { x, width } = node.getBoundingClientRect();
        return [x, width];
      }));
    const closed = await geometry();
    await project.click();
    await expect(project).toHaveAttribute('aria-expanded', 'true');
    await expect(disclosure).toHaveCSS('rotate', '90deg');
    await expect(disclosure).toHaveCSS('color', `rgb(${expectedMuted?.join(', ')})`);
    await expect.poll(overflow).toBeGreaterThan(0);
    expect(await geometry()).toEqual(closed);
    const scrollbar = await main.evaluate(node => {
      const thumb = getComputedStyle(node, '::-webkit-scrollbar-thumb');
      const track = getComputedStyle(node, '::-webkit-scrollbar-track');
      const button = getComputedStyle(node, '::-webkit-scrollbar-button');
      return [getComputedStyle(node, '::-webkit-scrollbar').width, thumb.backgroundColor, track.backgroundColor,
        button.display, button.width, button.height];
    });
    expect(scrollbar).toEqual(['6px', expect.not.stringMatching(/^rgba\(0, 0, 0, 0\)$/), 'rgba(0, 0, 0, 0)', 'none', '0px', '0px']);
    await project.click();
    await expect(project).toHaveAttribute('aria-expanded', 'false');
    await expect(disclosure).toHaveCSS('rotate', 'none');
    await expect.poll(overflow).toBe(0);
    expect(await geometry()).toEqual(closed);
  });
}
