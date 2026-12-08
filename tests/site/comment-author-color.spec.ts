import { expect, test } from '@playwright/test';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { measureAuthor, measureAuthorStates, measurePressedAuthor } from '../ui/comment-author-contrast.js';
import { pickCommentTarget } from '../ui/comment-target.js';

test.use({ reducedMotion: 'reduce' });

for (const [theme, language, ownName] of [['dark', 'en', 'You'], ['light', 'ru', 'Вы']] as const) {
  test(`static sandbox keeps comment authors readable while pressed in ${theme}`, async ({ page }, info) => {
    await setCanvasPreferences(page, theme, language);
    await page.goto('/');
    await page.getByRole('button', { name: /^(Explore demo|Перейти к демо)$/ }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const landing = page.locator('article[data-artboard-id="landing"]');
    await page.getByRole('button', { name: /^(Leave comment|Оставить комментарий)$/ }).click();
    await pickCommentTarget(page, landing.frameLocator('iframe').getByRole('link', { name: /^(How it works|Как это работает)$/ }));

    const composer = page.locator('.canvas-comment-composer');
    const composerAuthor = composer.locator('header').getByText(ownName, { exact: true });
    const draft = composer.getByRole('textbox');
    const measurements = await measureAuthorStates(composerAuthor, draft, composer.locator('.comment-settings-trigger'), 'Composer');
    measurements.push(await measurePressedAuthor(composerAuthor, draft, composerAuthor, 'Composer drag handle', true));
    await draft.fill('Review the product navigation');
    await draft.press('Enter');

    const thread = page.locator('.canvas-thread-popup .thread-detail');
    const root = thread.locator('.thread-primary-message .message p');
    await expect(root).toHaveText('Review the product navigation');
    const header = thread.locator('.thread-detail-meta');
    measurements.push(...await measureAuthorStates(header.getByText(ownName, { exact: true }), root, header, 'Thread heading'));
    const replyForm = thread.getByRole('textbox', { name: /^(Ответ в обсуждении|Reply to discussion)$/ });
    await replyForm.fill('The links look good');
    await replyForm.press('Enter');
    const reply = thread.locator('.thread-replies .message');
    const replyBody = reply.getByText('The links look good', { exact: true });
    await expect(replyBody).toBeVisible();
    measurements.push(await measureAuthor(reply.getByText(ownName, { exact: true }), replyBody, 'Reply'));

    const discussions = page.getByRole('button', { name: /^(All comments|Все комментарии)$/ });
    if (await discussions.getAttribute('aria-expanded') !== 'true') await discussions.click();
    const row = page.getByTestId('discussions-panel').locator('.discussion-row').filter({ hasText: 'Review the product navigation' });
    const rowHeader = row.locator('.discussion-row-meta');
    const rowAuthor = rowHeader.getByText(ownName, { exact: true });
    const rowBody = row.locator('.discussion-row-text');
    await expect(row).toHaveClass(/\bselected\b/);
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Selected discussion'));
    await thread.getByRole('button', { name: /^(Close comment|Закрыть комментарий)$/ }).click();
    await expect(row).not.toHaveClass(/\bselected\b/);
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Discussion'));
    await rowHeader.click();
    await thread.getByRole('button', { name: /^(Решить|Resolve)$/ }).click();
    await expect(row).toHaveClass(/\bresolved\b/);
    await expect(row).toHaveClass(/\bselected\b/);
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Selected resolved discussion'));
    await thread.getByRole('button', { name: /^(Close comment|Закрыть комментарий)$/ }).click();
    await expect(row).not.toHaveClass(/\bselected\b/);
    measurements.push(...await measureAuthorStates(rowAuthor, rowBody, rowHeader, 'Resolved discussion'));
    await info.attach('author-contrast', { body: JSON.stringify(measurements, null, 2), contentType: 'application/json' });
  });
}
