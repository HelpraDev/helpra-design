import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { artboardSchema } from '../../src/contracts/project.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import { threadSchema } from './comments.js';
import { test, expect } from './fixture.js';

const foregroundIframe = '[data-preview-layer="current"] iframe';

test('typing in SC01 survives SSE updates of SC02 and SC01', async ({ page, design }) => {
  const initial = await readFile(join(design.projectRoot, 'src/landing.html'), 'utf8');
  for (const [state, id, x] of [['desktop', 'SC01', 0], ['mobile', 'SC02', 550]] as const) {
    const file = join(design.projectRoot, `canvases/landing/pages/main/artboards/${state}/artboard.json`);
    const descriptor = artboardSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    await writeFile(join(design.projectRoot, `src/${id}.html`), initial);
    await writeFile(file, JSON.stringify({ ...descriptor, id, name: id, position: { x, y: 0 },
      viewport: { width: 500, height: 700 }, entrypoint: { kind: 'html', path: `src/${id}.html` } }));
  }
  const board = (id: string) => page.locator(`article[data-artboard-id="${id}"]`);
  const heading = (id: string) => board(id).frameLocator(foregroundIframe).locator('[data-design-id="hero-title"]');
  await page.addInitScript(() => {
    addEventListener('message', event => {
      if (event.data?.type === 'query-tree') document.documentElement.dataset.queriedTree = 'true';
    });
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=SC01`);
  await expect(heading('SC02')).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await pickCommentTarget(page, heading('SC01'));
  const composer = page.getByRole('region', { name: 'Новый комментарий' });
  const textarea = composer.getByRole('textbox');
  await expect(textarea).toBeFocused();
  const fileName = 'draft.png';
  await composer.locator('input[type=file]').setInputFiles({ name: fileName, mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64') });
  await expect(composer.getByAltText(fileName)).toBeVisible();
  await textarea.fill('[]');
  await textarea.press('ArrowLeft');
  const probe = await textarea.evaluateHandle(element => {
    if (!(element instanceof HTMLTextAreaElement)) throw new Error('Missing comment textarea');
    const popup = element.closest('section');
    const state = { focusouts: 0, activeChanges: 0 };
    element.addEventListener('focusout', () => state.focusouts++);
    const observer = new MutationObserver(() => { if (document.activeElement !== element) state.activeChanges++; });
    observer.observe(document.body, { subtree: true, childList: true });
    return { element, popup, state, observer };
  });
  const original = await board('SC01').locator('iframe').elementHandle();
  const originalSrc = await board('SC01').locator('iframe').getAttribute('src');
  const rendered: string[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/design_render')) rendered.push(request.postDataJSON().artboardId);
  });
  let body = '';
  for (const id of ['SC02', 'SC01']) {
    const old = await board(id).locator(foregroundIframe).elementHandle();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const replacement = (url: URL) => url.origin === design.previewOrigin && url.pathname.endsWith('/' + id + '.html');
    await page.route(replacement, async route => { await hold; await route.continue(); });
    const ready = page.waitForResponse(r => r.url().endsWith('/design_render') && r.request().postDataJSON().artboardId === id && r.ok());
    const revision = page.waitForResponse('**/api/operations/design_get_context');
    await writeFile(join(design.projectRoot, `src/${id}.html`), initial.replace('Good work starts', `${id} updated`));
    let typing = true;
    const keyboard = (async () => {
      while (typing) {
        const character = String.fromCharCode(97 + body.length % 26);
        await page.keyboard.type(character, { delay: 24 });
        body += character;
      }
    })();
    try {
      await Promise.all([revision, ready]);
      await expect(board(id).locator('iframe')).toHaveCount(2);
      expect(await old?.isVisible()).toBe(true);
      await expect(heading(id)).toContainText('Good work starts');
      const submit = composer.getByRole('button', { name: 'Добавить комментарий' });
      if (id === 'SC01') await expect(submit).toBeDisabled();
      else await expect(submit).toBeEnabled();
      release();
      await expect(heading(id)).toContainText(`${id} updated`);
      await expect(board(id).locator('iframe')).toHaveCount(1);
      expect(await old?.evaluate(element => element.isConnected)).toBe(false);
      expect(await heading(id).evaluate(el => el.ownerDocument.documentElement.dataset.queriedTree)).toBeUndefined();
    } finally {
      release();
      typing = false;
      await keyboard;
      await page.unroute(replacement);
    }
    expect(await probe.evaluate(({ element, popup, state }) => ({ ...state,
      sameTextarea: document.querySelector('.canvas-comment-composer textarea') === element,
      samePopup: document.querySelector('.canvas-comment-composer') === popup,
      focused: document.activeElement === element, value: element.value, start: element.selectionStart, end: element.selectionEnd,
    }))).toEqual({ focusouts: 0, activeChanges: 0, sameTextarea: true, samePopup: true, focused: true,
      value: `[${body}]`, start: body.length + 1, end: body.length + 1 });
    if (id === 'SC02') {
      expect(rendered).toEqual(['SC02']);
      expect(await original?.evaluate(el => el.isConnected)).toBe(true);
      expect(await board('SC01').locator('iframe').getAttribute('src')).toBe(originalSrc);
    }
  }
  expect(rendered).toEqual(['SC02', 'SC01']);
  // A live target must stay unique. Hydration can add or remove a duplicate after SDK readiness.
  const submit = composer.getByRole('button', { name: 'Добавить комментарий' });
  await expect(submit).toBeEnabled();
  await heading('SC01').evaluate(element => { element.after(element.cloneNode(true)); });
  await expect(submit).toBeDisabled();
  await heading('SC01').last().evaluate(element => element.remove());
  await expect(submit).toBeEnabled();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue(`[${body}]`);
  expect(await probe.evaluate(({ state }) => state)).toEqual({ focusouts: 0, activeChanges: 0 });
  await probe.evaluate(({ observer }) => observer.disconnect());
  const saved = page.waitForResponse('**/api/operations/design_create_comment');
  await composer.getByRole('button', { name: 'Добавить комментарий' }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  const { data } = z.object({ data: threadSchema }).parse(await response.json());
  expect(data.target).toMatchObject({ artboardId: 'SC01', nodeId: 'hero-title' });
  expect(data.messages[0]?.attachments?.map(image => image.fileName)).toEqual([fileName]);
  expect(data.messages[0]?.body).toBe(`[${body}]`);
  await expect(board('SC01').locator('iframe')).toHaveAttribute('src', new RegExp(data.observed.renderId ?? 'missing-render'));
});

test('a scrolled region draft is saved at its original document coordinates after SSE', async ({ design, page }) => {
  const artboardId = 'artboard-landing-desktop';
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const board = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const iframe = board.locator(foregroundIframe);
  const body = iframe.contentFrame().locator('body');
  await expect(body).toBeVisible();
  await expect(board.locator('.preview-loading')).toHaveCount(0);
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const scroll = await body.evaluate(() => {
    scrollTo(0, document.documentElement.scrollHeight);
    return scrollY;
  });
  expect(scroll).toBeGreaterThan(0);
  const bounds = await iframe.boundingBox();
  if (!bounds) throw new Error('Missing preview bounds');
  const start = { x: bounds.x + bounds.width * 0.1, y: bounds.y + bounds.height * 0.8 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 30, start.y + 16, { steps: 4 });
  await page.mouse.up();
  const composer = page.getByRole('region', { name: 'Новый комментарий' });
  const textarea = composer.getByRole('textbox');
  await textarea.fill('Scrolled region');
  const src = await iframe.getAttribute('src');
  if (!src) throw new Error('Missing original preview URL');
  const source = join(design.projectRoot, 'src/landing.html');
  await writeFile(source, (await readFile(source, 'utf8')) + '\n<!-- region refresh -->\n');
  await expect(iframe).not.toHaveAttribute('src', src);
  await expect.poll(() => body.evaluate(() => scrollY)).toBe(scroll);
  await expect(textarea).toBeFocused();
  await expect(composer.getByRole('button', { name: 'Добавить комментарий', exact: true })).toBeEnabled();
  const saved = page.waitForResponse('**/api/operations/design_create_comment');
  await textarea.press('Enter');
  const { data } = z.object({ data: threadSchema }).parse(await (await saved).json());
  expect(data.target).toMatchObject({ artboardId, kind: 'region' });
  expect(data.target.rect?.y).toBeGreaterThan(scroll);
  expect(data.observed.scroll.y).toBe(scroll);
  await expect(iframe).toHaveAttribute('src', new RegExp(data.observed.renderId ?? 'missing-render'));
});
