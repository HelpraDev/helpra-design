import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { expect, test } from './fixture.js';

const labels = {
  ru: {
    title: 'Нравится Helpra Design?',
    description: 'Звезда на GitHub помогает проекту расти и находить новых пользователей.',
    star: 'Поставить звезду', later: 'Позже', close: 'Больше не показывать',
  },
  en: {
    title: 'Enjoying Helpra Design?',
    description: 'A star on GitHub helps the project grow and reach more people.',
    star: 'Star on GitHub', later: 'Later', close: "Don't show again",
  },
};
const viewports = [
  { name: 'ultra-narrow', width: 200, height: 844, allowWrap: true },
  { name: 'ultra-narrow', width: 220, height: 844, allowWrap: true },
  { name: 'narrow', width: 390, height: 844, allowWrap: false },
  { name: 'wide', width: 1280, height: 800, allowWrap: false },
];

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Missing geometry for ${locator}`);
  return { ...box, right: box.x + box.width, bottom: box.y + box.height };
}

type Edges = Pick<Awaited<ReturnType<typeof bounds>>, 'x' | 'y' | 'right' | 'bottom'>;

function expectContained(inner: Edges, outer: Edges, label: string) {
  expect(inner.x, `${label} left`).toBeGreaterThanOrEqual(outer.x);
  expect(inner.y, `${label} top`).toBeGreaterThanOrEqual(outer.y);
  expect(inner.right, `${label} right`).toBeLessThanOrEqual(outer.right);
  expect(inner.bottom, `${label} bottom`).toBeLessThanOrEqual(outer.bottom);
}

async function textGeometry(locator: Locator, label: string) {
  return locator.evaluate((element, text) => {
    const node = [...element.childNodes].find(child => child.nodeType === Node.TEXT_NODE && child.textContent?.trim() === text);
    if (!node?.textContent) throw new Error(`Missing text node for ${text}`);
    const start = node.textContent.indexOf(text);
    const range = document.createRange();
    const rects = (offset: number, length: number) => {
      range.setStart(node, start + offset);
      range.setEnd(node, start + offset + length);
      return [...range.getClientRects()].map(({ x, y, right, bottom }) => ({ x, y, right, bottom }));
    };
    return {
      lines: rects(0, text.length),
      words: [...text.matchAll(/\S+/g)].map(({ 0: word, index }) => ({ word, lines: rects(index, word.length) })),
    };
  }, label);
}

async function expectNoHorizontalOverflow(prompt: Locator) {
  const overflow = await prompt.evaluate(card => {
    const stack = card.closest('.toast-stack');
    if (!stack) throw new Error('Missing toast stack');
    const page = card.ownerDocument.documentElement;
    return {
      card: card.scrollWidth - card.clientWidth,
      stack: stack.scrollWidth - stack.clientWidth,
      page: page.scrollWidth - page.clientWidth,
    };
  });
  expect(overflow).toEqual({ card: 0, stack: 0, page: 0 });
}

for (const language of ['ru', 'en'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    for (const { name: size, width, height, allowWrap } of viewports) {
      test(`lays out the GitHub star prompt in ${language}/${theme}/${size} at ${width}x${height}`, async ({ design, page }, info) => {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        await page.addInitScript(({ language, theme }) => {
          localStorage.setItem('helpra.ui.language', language);
          localStorage.setItem('helpra-design-ui-theme', theme);
          localStorage.setItem('helpra-design:github-star-prompt:test', 'true');
          localStorage.setItem('helpra-design:github-star-prompt:v1', JSON.stringify({ hasValueAction: true }));
        }, { language, theme });
        await page.goto(design.controlOrigin);

        const text = labels[language];
        const prompt = page.getByRole('complementary', { name: text.title });
        const title = prompt.getByRole('heading', { name: text.title });
        const description = prompt.locator('p');
        const close = prompt.getByRole('button', { name: text.close });
        const star = prompt.getByRole('link', { name: text.star });
        const later = prompt.getByRole('button', { name: text.later });
        await expect(prompt).toBeVisible();
        await expect(description).toBeVisible();
        await expect(description).toHaveText(text.description);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await page.evaluate(async () => { await document.fonts.ready; });

        const captureDir = process.env.HELPRA_GITHUB_STAR_CAPTURE_DIR;
        const name = `${language}-${theme}-${size}-${width}x${height}.png`;
        await page.screenshot({ path: captureDir ? join(captureDir, name) : info.outputPath(name), animations: 'disabled' });

        const [card, heading, body, dismiss, primary, secondary] = await Promise.all([
          bounds(prompt), bounds(title), bounds(description), bounds(close), bounds(star), bounds(later),
        ]);
        expect(heading.bottom, 'title above description').toBeLessThanOrEqual(body.y);
        expect(body.bottom, 'description above actions').toBeLessThanOrEqual(primary.y);
        expect(heading.right, 'close button beside title').toBeLessThanOrEqual(dismiss.x);
        expect(dismiss.y + dismiss.height / 2).toBeCloseTo(heading.y + heading.height / 2, 0);
        expect(dismiss.bottom, 'close button clear of description').toBeLessThanOrEqual(body.y);
        expect(dismiss.bottom, 'close button clear of both actions').toBeLessThanOrEqual(Math.min(primary.y, secondary.y));
        if (allowWrap && secondary.y > primary.y) {
          expect(primary.bottom, 'primary action above wrapped secondary action').toBeLessThanOrEqual(secondary.y);
          expect(secondary.x).toBeCloseTo(primary.x, 0);
        } else {
          expect(primary.right, 'primary action beside secondary action').toBeLessThanOrEqual(secondary.x);
          expect(primary.y).toBeCloseTo(secondary.y, 0);
        }
        for (const [part, box] of [[title, heading], [description, body], [close, dismiss], [star, primary], [later, secondary]] as const) {
          expectContained(box, card, String(part));
          await expect(part).toBeInViewport({ ratio: 1 });
        }
        await expect(prompt).toBeInViewport({ ratio: 1 });
        await expectNoHorizontalOverflow(prompt);

        const titleText = await textGeometry(title.getByText(text.title, { exact: true }), text.title);
        if (!allowWrap) expect(titleText.lines, 'title lines').toHaveLength(1);
        for (const line of titleText.lines) {
          expectContained(line, heading, 'title text');
          expect(line.right, 'title text clear of close button').toBeLessThanOrEqual(dismiss.x);
        }
        const descriptionText = await textGeometry(description, text.description);
        for (const { word, lines } of [...titleText.words, ...descriptionText.words]) {
          expect(lines, `lines occupied by ${word}`).toHaveLength(1);
        }
        for (const [action, label, box] of [[star, text.star, primary], [later, text.later, secondary]] as const) {
          const { lines } = await textGeometry(action, label);
          expect(lines, `${label} text lines`).toHaveLength(1);
          for (const line of lines) expectContained(line, box, label);
        }
        await expect(star).toHaveCSS('white-space', 'nowrap');
        await expect(later).toHaveCSS('white-space', 'nowrap');
        await expectCompactPopup(prompt, theme, 'lift');
      });
    }
  }
}
