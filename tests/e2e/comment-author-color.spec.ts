import type { Locator } from '@playwright/test';
import { externalAuthStateSchema } from '../../src/contracts/external-auth.js';
import { measureAuthor, measureAuthorStates, measurePressedAuthor } from '../ui/comment-author-contrast.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { canvasUrl, openComment, saveComment } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { moveCommentPopupLeft } from './comment-popup-drag-steps.js';
import { threadSchema } from './comments.js';
import { expect, test } from './fixture.js';

const rootBody = 'Root comment';
test.use({ reducedMotion: 'reduce' });

for (const [theme, language, ownName] of [['dark', 'ru', 'Вы'], ['light', 'en', 'You']] as const) {
  test(`uses readable Helpra copper for comment authors in ${theme}`, async ({ design, page }, info) => {
    await installHost(page, theme, language, async () => ({ delivered: true }));
    await page.goto(canvasUrl(design));
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const composer = await openComment(page);
    const composerAuthor = composer.locator('header').getByText(ownName, { exact: true });
    const draft = composer.getByRole('textbox');
    const measurements = await measureAuthorStates(composerAuthor, draft, composer.locator('.comment-settings-trigger'), 'Composer');
    measurements.push(await measurePressedAuthor(composerAuthor, draft, composerAuthor, 'Composer drag handle', true));
    await composer.screenshot({ path: info.outputPath('composer.png') });
    const threadId = await saveComment(page, composer, rootBody);
    const target = { workingCopyId: design.workingCopyId, threadId };
    await design.client.operation('design_reply_comment', {
      ...target, expectedThreadVersion: 1, body: 'Human reply',
    }, threadSchema);
    const thread = await design.agent.operation('design_reply_comment', {
      ...target, expectedThreadVersion: 2, body: 'Agent reply', authorName: 'Sample Project',
    }, threadSchema);

    await page.goto(canvasUrl(design) + '&threadId=' + threadId);
    const detail = page.locator('.canvas-thread-popup .thread-detail');
    const root = detail.locator('.thread-primary-message .message p');
    await expect(root).toHaveText(rootBody);
    const threadHeader = detail.locator('.thread-detail-meta');
    measurements.push(...await measureAuthorStates(threadHeader.getByText(ownName, { exact: true }), root, threadHeader, 'Thread heading'));
    const replies = detail.locator('.thread-replies .message');
    await expect(replies.locator('.message-heading strong')).toHaveText([ownName, 'Sample Project']);
    for (const [index, name] of ['Human reply', 'Agent reply'].entries()) {
      const reply = replies.nth(index);
      measurements.push(await measureAuthor(reply.locator('.message-heading strong'), reply.locator('p'), name));
    }
    await detail.screenshot({ path: info.outputPath('thread.png') });

    const discussions = page.getByRole('button', { name: /^(Все комментарии|All comments)$/, exact: true });
    await discussions.click();
    const row = page.getByTestId('discussions-panel').locator('.discussion-row').filter({ hasText: rootBody });
    const rowAuthor = row.locator('.discussion-row-meta').getByText(ownName, { exact: true });
    const rowBody = row.locator('.discussion-row-text');
    await expect(row).toHaveClass(/\bselected\b/);
    const rowHeader = row.locator('.discussion-row-meta');
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Selected discussion'));
    await detail.getByRole('button', { name: /^(Закрыть комментарий|Close comment)$/ }).click();
    await expect(row).not.toHaveClass(/\bselected\b/);
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Discussion'));
    await page.mouse.move(0, 0);

    await design.client.operation('design_set_comment_status', {
      ...target, expectedThreadVersion: thread.threadVersion, status: 'resolved',
    }, threadSchema);
    await page.getByTestId('discussions-panel').getByRole('button', { name: /^(Закрытые|Resolved) 1$/, exact: true }).click();
    await expect(row).toHaveClass(/\bresolved\b/);
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Resolved discussion'));
    await rowHeader.click();
    await expect(row).toHaveClass(/\bselected\b/);
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Selected resolved discussion'));
    await row.screenshot({ path: info.outputPath('discussion.png') });
    await info.attach('author-contrast', { body: JSON.stringify(measurements, null, 2), contentType: 'application/json' });
  });
}

test('rejects an author with transparent rendered glyphs', async ({ design, page }) => {
  await installHost(page, 'light', 'en', async () => ({ delivered: true }));
  await page.goto(canvasUrl(design));
  const composer = await openComment(page);
  const author = composer.locator('header .comment-author');
  const body = composer.getByRole('textbox');
  await measureAuthor(author, body, 'Visible author');
  await author.evaluate(element => {
    element.style.webkitTextFillColor = 'transparent';
  });
  await expect(measureAuthor(author, body, 'Transparent author')).rejects.toThrow('No author glyphs were painted');
});

async function headingGeometry(button: Locator) {
  await expect(button).toBeVisible();
  return button.evaluate(async element => {
    await document.fonts.ready;
    const text = document.createRange();
    text.selectNodeContents(element);
    return { width: element.getBoundingClientRect().width, lines: text.getClientRects().length };
  });
}

for (const [language, ownName, title] of [
  ['ru', 'Вы', 'Новый комментарий'],
  ['en', 'You', 'New comment'],
] as const) test(`keeps the composer heading intact with a 128-character external name in ${language}`, async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: language, viewport: { width: 1440, height: 1000 } });
      await page.addInitScript(locale => {
        if (window === window.top) localStorage.setItem('helpra.ui.language', locale);
      }, language);
      const target = new URL('/?artboardId=artboard-landing-desktop', fixture.controlOrigin);
      target.searchParams.set('workingCopyId', fixture.a.workingCopyId);
      await page.goto(target.href);
      await page.getByLabel('Email', { exact: true }).fill(fixtureEmail('client'));
      await page.getByLabel(/^(Пароль|Password)$/).fill(admin.password);
      await page.getByRole('button', { name: /^(Войти|Sign in)$/ }).click();
      const composer = await openComment(page);
      const author = composer.locator('header .comment-author');
      await expect(author).toHaveText('client');
      await expect(author).toHaveAttribute('data-private', '');
      const settings = composer.getByRole('button', { name: title, exact: true });
      const original = await headingGeometry(settings);
      expect(original.lines).toBe(1);

      const longName = (language === 'ru' ? 'Ж' : 'W').repeat(128);
      await page.goto(new URL('/settings/profile', fixture.controlOrigin).href);
      await page.getByLabel(/^(Имя|Name)$/).fill(longName);
      await page.getByRole('button', { name: /^(Сохранить|Save)$/ }).click();
      await expect(page.getByRole('status')).toHaveText(/Изменения сохранены|Changes saved/);
      await page.goto(target.href);
      await openComment(page);
      await expect(author).toHaveText(longName);
      expect(await headingGeometry(settings)).toEqual(original);
      await expect(author).toHaveCSS('text-overflow', 'ellipsis');
      await expect(author).toHaveCSS('overflow-x', 'hidden');
      await expect(author).toHaveCSS('white-space', 'nowrap');
      expect(await author.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
      expect(await moveCommentPopupLeft(composer)).toBeLessThan(-20);
      await settings.click();
      await expect(settings).toHaveAttribute('aria-expanded', 'true');
      await composer.getByRole('button', { name: /^(Закрыть комментарий|Close comment)$/ }).click();
      await expect(composer).toBeHidden();

      const state = externalAuthStateSchema.parse(await page.evaluate(async () =>
        (await fetch('/api/auth/session')).json()));
      if (!state.user) throw new Error('Expected a signed-in session');
      const blankName = { ...state, user: { ...state.user, name: '  ' } };
      await page.route('**/api/auth/session', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        await route.fulfill({ json: blankName });
      });
      await page.reload();
      const fallbackComposer = await openComment(page);
      await expect(fallbackComposer.locator('header .comment-author')).toHaveText(ownName);
    } finally {
      await browser.close();
    }
  } finally {
    await fixture.close();
  }
});
