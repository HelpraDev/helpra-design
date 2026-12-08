import type { Locator } from '@playwright/test';
import sharp from 'sharp';
import { createComment, threadSchema } from './comments.js';
import { expect, test } from './fixture.js';

const compactViewport = { width: 1200, height: 410 };
test.use({ viewport: compactViewport, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function expectDeleteIcon(button: Locator, theme: 'dark' | 'light') {
  const hex = theme === 'dark' ? '#ee735f' : '#b14639';
  const stroke = theme === 'dark' ? 'rgb(238, 115, 95)' : 'rgb(177, 70, 57)';
  const hover = theme === 'dark' ? 'rgb(74, 47, 41)' : 'rgb(240, 217, 208)';
  const icon = button.locator('svg');
  await expect(icon).toHaveClass(/\blucide-trash\b/);
  expect(await icon.evaluate(element => getComputedStyle(element).getPropertyValue('--text-error').trim())).toBe(hex);
  await expect(icon).toHaveCSS('stroke', stroke);
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect.poll(async () => {
    // The thread card can finish repositioning after the first hover.
    if (!await button.evaluate(element => element.matches(':hover'))) await button.hover();
    return button.evaluate(element => getComputedStyle(element).backgroundColor);
  }).toBe(hover);
  await expect(icon).toHaveCSS('stroke', stroke);
}

async function hairline(header: Locator) {
  return header.evaluate(element => {
    const style = getComputedStyle(element, '::after');
    return {
      opacity: style.opacity, height: style.height, color: style.backgroundColor,
      duration: style.transitionDuration, easing: style.transitionTimingFunction,
    };
  });
}

async function expectScrollbarUnaffected(scroll: Locator) {
  const screenshot = () => scroll.screenshot({ animations: 'disabled' });
  const transparentEdge = /rgba\(0, 0, 0, 0\)|transparent/;
  await expect(scroll).toHaveCSS('mask-image', transparentEdge);
  const masked = await screenshot();
  const gutter = await scroll.evaluate(element => element.getBoundingClientRect().width - element.clientWidth);
  expect(gutter).toBe(6);
  const { width, height } = await sharp(masked).metadata();
  const crop = (image: Buffer) => sharp(image)
    .extract({ left: width - gutter, top: 0, width: gutter, height }).removeAlpha().raw().toBuffer();
  const pixels = await crop(masked);
  const pixelAt = (y: number) => {
    const offset = (y * gutter + Math.floor(gutter / 2)) * 3;
    return pixels.subarray(offset, offset + 3);
  };
  expect(pixelAt(12)).not.toEqual(pixelAt(Math.floor(height / 2)));

  await scroll.evaluate(element => {
    element.style.setProperty('--scroll-fade-top-edge', 'var(--ink)');
    element.style.setProperty('--scroll-fade-bottom-edge', 'var(--ink)');
  });
  try {
    await expect(scroll).not.toHaveCSS('mask-image', transparentEdge);
    const reference = await crop(await screenshot());
    const maxChannelDelta = pixels.reduce((max, color, index) => Math.max(max, Math.abs(color - reference.readUInt8(index))), 0);
    expect(maxChannelDelta).toBeLessThanOrEqual(1);
  } finally {
    await scroll.evaluate(element => {
      element.style.removeProperty('--scroll-fade-top-edge');
      element.style.removeProperty('--scroll-fade-bottom-edge');
    });
  }
}

for (const theme of ['dark', 'light'] as const) {
  test(`discussions fade only where content can scroll and show danger trash in ${theme}`, async ({ design, page }, info) => {
    await page.addInitScript(value => {
      if (window !== window.top) return;
      localStorage.setItem('helpra-design-ui-theme', value);
      localStorage.setItem('helpra.ui.language', 'en');
      window.helpraDesignHost = {
        getContext: async () => ({
          host: 'desktop', authMode: 'trusted-local', theme: value, locale: 'en',
          activeAgent: { id: 'fixture-chat', kind: 'session', name: 'Fixture chat' }, availableAgents: [],
          capabilities: { sendToAgent: true, nativeContextMenu: true, revealInFolder: false, fullscreenToggle: false },
        }),
        onContextChanged: () => () => {}, contextMenu() {}, sendToAgent: async () => ({ delivered: false }),
      };
    }, theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
    const resolved = await createComment(design);
    await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: resolved.id,
      expectedThreadVersion: resolved.threadVersion, status: 'resolved',
    }, threadSchema);
    for (let index = 1; index < 6; index += 1) await createComment(design);
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
    const allComments = page.getByRole('button', { name: 'All comments', exact: true });
    await allComments.click();

    const panel = page.getByTestId('discussions-panel');
    const rows = panel.locator('.discussion-row');
    const header = panel.locator('header');
    const scroll = panel.locator('.discussions-scroll');
    const expectNoFade = async () => {
      await expect(scroll).not.toHaveAttribute('data-content-above');
      await expect(scroll).not.toHaveAttribute('data-content-below');
      await expect(scroll).toHaveCSS('mask-image', 'none');
      await expect.poll(() => hairline(header)).toMatchObject({ opacity: '0' });
    };
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const archive = panel.getByRole('button', { name: 'Resolved 1', exact: true });
    await expect(archive).toHaveAttribute('aria-expanded', 'false');
    await archive.click();
    await expect(rows).toHaveCount(6);
    await scroll.evaluate(element => { element.scrollTop = 0; });
    await expect(scroll).not.toHaveAttribute('data-content-above');
    await expect(scroll).toHaveAttribute('data-content-below', '');
    await expect(scroll).toHaveCSS('mask-image', /28px.*linear-gradient/);
    await expect.poll(() => hairline(header)).toMatchObject({ opacity: '0', height: '1px' });
    await expectDeleteIcon(rows.first().getByRole('button', { name: 'Delete discussion', exact: true }), theme);

    await rows.first().locator('.discussion-row-body').click();
    const thread = page.locator('.canvas-thread-popup');
    await expect(thread).toBeVisible();
    await expectDeleteIcon(thread.locator('footer').getByRole('button', { name: 'Delete', exact: true }), theme);
    await expect(scroll).toHaveAttribute('data-content-below', '');
    await thread.getByRole('button', { name: 'Close comment', exact: true }).click();
    await expect(thread).toBeHidden();
    await expect(scroll).toHaveAttribute('data-content-below', '');
    await rows.first().getByRole('button', { name: '+ Add to pool', exact: true }).click();

    await scroll.hover();
    await page.mouse.wheel(0, 100);
    await expect(scroll).toHaveAttribute('data-content-above', '');
    await expect(scroll).toHaveAttribute('data-content-below', '');
    await expect(scroll).toHaveCSS('mask-image', /18px.*28px.*linear-gradient/);
    await expect.poll(() => hairline(header)).toMatchObject({
      opacity: '1', height: '1px', color: theme === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(55, 50, 44, 0.12)',
      duration: '0.12s', easing: 'cubic-bezier(0.2, 0, 0, 1)',
    });
    await page.mouse.move(0, 0);
    await panel.screenshot({ path: info.outputPath(`discussions-scroll-fade-${theme}.png`) });
    await scroll.evaluate(element => { element.scrollTop = 10; });
    await expectScrollbarUnaffected(scroll);

    await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(scroll).toHaveAttribute('data-content-above', '');
    await expect(scroll).not.toHaveAttribute('data-content-below');
    await expect(scroll).toHaveCSS('mask-image', /18px.*linear-gradient/);
    const resolvedRow = rows.filter({ has: page.getByRole('button', { name: 'Reopen discussion', exact: true }) });
    await expect(resolvedRow).toHaveCSS('opacity', '1');
    await expectDeleteIcon(resolvedRow.getByRole('button', { name: 'Delete discussion', exact: true }), theme);

    await page.locator('.comment-pool-segment > button').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Show pool' }).click();
    await expect(rows).toHaveCount(1);
    await expectNoFade();
    await allComments.click();
    await expect(archive).toHaveAttribute('aria-expanded', 'false');
    await archive.click();
    await expect(rows).toHaveCount(6);
    await expect(scroll).toHaveAttribute('data-content-below', '');

    await page.setViewportSize({ ...compactViewport, height: 1000 });
    await expectNoFade();
    await page.setViewportSize(compactViewport);
    await expect(scroll).toHaveAttribute('data-content-below', '');
    for (let remaining = 5; remaining >= 1; remaining -= 1) {
      await rows.first().getByRole('button', { name: 'Delete discussion', exact: true }).click();
      await expect(rows).toHaveCount(remaining);
    }
    await expectNoFade();
  });
}
