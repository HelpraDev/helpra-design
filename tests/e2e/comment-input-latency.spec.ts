import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { commentTargetPoint } from '../ui/comment-target.js';
import { fakeOrca } from '../fixtures/orca.js';
import { test, expect } from './fixture.js';

const orca = fakeOrca();
const saveComment = /^(Добавить комментарий|Сохранить|Отправить)$/u;
test.use({ userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0', orcaCommand: async ({}, use) => { await use(orca.run); } });

async function observeDraftInput(page: Page, firstCharacter: string, stallAfterFocusMs = 0) {
  await page.evaluate(({ firstCharacter, stallAfterFocusMs }) => {
    document.addEventListener('pointerup', event => performance.mark('released', { startTime: event.timeStamp }), { capture: true, once: true });
    window.addEventListener('blur', () => performance.mark('editor-blur'));
    let firstFocus = true;
    for (const type of ['focusin', 'input', 'focusout']) {
      document.addEventListener(type, event => {
        const field = event.target;
        if (!event.isTrusted || !(field instanceof HTMLTextAreaElement) || !field.closest('.canvas-comment-composer')) return;
        performance.mark('draft-' + type, { startTime: event.timeStamp });
        if (type !== 'focusin' || !firstFocus) return;
        firstFocus = false;
        queueMicrotask(() => {
          const deadline = performance.now() + stallAfterFocusMs;
          while (performance.now() < deadline) { /* Negative control: the editor is busy after focus. */ }
          if (document.activeElement !== field) return;
          // Chromium performs a native edit and emits a trusted InputEvent without a CDP round-trip.
          // Explicit keyboard typing follows and must preserve the resulting text and focus.
          document.execCommand('insertText', false, firstCharacter);
        });
      }, true);
    }
  }, { firstCharacter, stallAfterFocusMs });
}

async function draftInputLatency(page: Page) {
  return page.evaluate(() => {
    const time = (name: string) => performance.getEntriesByName(name)[0]?.startTime;
    const released = time('released');
    const focused = time('draft-focusin');
    const input = performance.getEntriesByName('draft-input');
    const first = input[0]?.startTime;
    const last = input.at(-1)?.startTime;
    if (released === undefined || focused === undefined || first === undefined || last === undefined) {
      throw new Error('Missing release, focus or trusted input event on the active draft');
    }
    return {
      gestureToFocus: focused - released,
      gestureToInput: first - released,
      firstInputTime: performance.timeOrigin + first,
      lastInputTime: performance.timeOrigin + last,
    };
  });
}

async function expectHittableDraft(field: Locator) {
  expect(await field.evaluate(element => {
    const { left, top } = element.getBoundingClientRect();
    return document.activeElement === element && document.elementFromPoint(left + 12, top + 12) === element;
  })).toBe(true);
}

function expectInputWithinBudget(gestureToInput: number) {
  expect(gestureToInput, 'pointerup to trusted input').toBeLessThan(50);
}

function expectDraftReady({ gestureToFocus, gestureToInput }: Awaited<ReturnType<typeof draftInputLatency>>) {
  expect(gestureToFocus, 'pointerup to focusin').toBeGreaterThanOrEqual(0);
  expect(gestureToFocus, 'pointerup to focusin').toBeLessThan(50);
  expect(gestureToInput, 'pointerup to trusted input').toBeGreaterThanOrEqual(gestureToFocus);
  expectInputWithinBudget(gestureToInput);
}

for (const gesture of ['region', 'click'] as const) {
  test(`${gesture} on a clone accepts the first keystroke while preview and discovery are pending`, async ({ design, page }, info) => {
    orca.state.origin = design.controlOrigin;
    orca.state.workingCopyId = design.workingCopyId;
    const { artboardId } = await design.client.operation('design_duplicate_artboard', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, operationId: 'clone-for-comment',
      sourceArtboardId: 'artboard-landing-desktop', targetCanvasId: 'canvas-admin', targetPageId: 'page-admin', cloneContent: 'full',
    }, z.object({ artboardId: z.string() }));

    // The oldest supported service exposes the unscoped discovery route.
    await page.route('**/api/working-copies/*/agent-targets', route => route.fulfill({ status: 404, json: {} }));
    const waiting = ['**/api/agent-targets', '**/api/operations/design_list_comments', '**/api/operations/design_inspect'];
    let releaseReads = () => {};
    const firstInput = new Promise<void>(resolve => { releaseReads = resolve; });
    for (const path of waiting) await page.route(path, async route => {
      await firstInput;
      await delay(5000);
      await route.continue().catch(() => { /* The tab may have retired an older read. */ });
    });
    await page.addInitScript(({ previewOrigin, controlOrigin }) => {
      if (location.origin !== previewOrigin) return;
      window.addEventListener('message', event => {
        if (event.source !== parent || event.origin !== controlOrigin || event.data?.protocol !== 'helpra-design-preview') return;
        if (event.data.type === 'query-tree') performance.mark('comment-test-tree');
        if (event.data.type === 'pick-comment' && event.isTrusted) {
          event.stopImmediatePropagation();
          setTimeout(() => window.dispatchEvent(new MessageEvent('message', {
            origin: event.origin, source: parent, data: event.data,
          })), 5000);
        }
      });
    }, { previewOrigin: design.previewOrigin, controlOrigin: design.controlOrigin });
    const completed = new Set<string>();
    page.on('response', response => { if (response.ok()) completed.add(new URL(response.url()).pathname); });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
    const board = page.locator(`article[data-artboard-id="${artboardId}"]`);
    const preview = board.frameLocator('iframe');
    const control = preview.getByRole('button', { name: 'Start your workspace' });
    const nodeId = await control.getAttribute('data-design-id');
    const { x, y } = await commentTargetPoint(control);
    await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
    await page.mouse.move(x, y);
    await page.mouse.down();
    if (gesture === 'region') await page.mouse.move(x + 10, y + 18);

    await observeDraftInput(page, 'F');
    const textarea = page.getByPlaceholder('Добавить комментарий…');
    try {
      await page.mouse.up();
      await expect(textarea).toHaveValue('F');
      await expectHittableDraft(textarea);
      await page.keyboard.type('irst draft');
    } finally { releaseReads(); }
    expect(await textarea.inputValue()).toBe('First draft');
    const submit = page.getByRole('button', { name: saveComment });
    if (gesture === 'click') expect(await submit.isDisabled()).toBe(true);
    const timing = await draftInputLatency(page);
    await info.attach('input-latency-ms', { body: JSON.stringify(timing), contentType: 'application/json' });
    expectDraftReady(timing);

    const field = await textarea.evaluateHandle(el => el as HTMLTextAreaElement);
    const originalHeight = await field.evaluate(el => el.clientHeight);
    const frames = page.frames().filter(frame => frame.url().startsWith(design.previewOrigin));
    expect(frames.length).toBeGreaterThan(0);
    // A hydrated catalog scenario focuses its dialog after mounting. Exercise that
    // path in every mounted frame while actual keyboard events flow to the draft.
    await Promise.all(frames.map(frame => frame.evaluate(() => {
      const dialog = document.createElement('dialog');
      dialog.tabIndex = -1;
      const input = document.createElement('input');
      document.body.append(dialog, input);
      for (const delay of [100, 2000, 5100]) setTimeout(() => {
        dialog.showModal();
        dialog.focus({ preventScroll: true });
        window.focus();
        dialog.close();
        input.select();
        performance.mark('authored-focus');
      }, delay);
    })));
    let body = 'First draft';
    const lineCount = gesture === 'click' ? 22 : 12;
    for (let line = 0; line < lineCount; line++) {
      const part = ' keep typing ' + line;
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(part, { delay: 34 });
      body += '\n' + part;
      expect(await field.evaluate(el => ({
        focused: document.activeElement === el, value: el.value, caret: el.selectionStart,
      }))).toEqual({ focused: true, value: body, caret: body.length });
    }
    expect(await field.evaluate(el => el.clientHeight)).toBeGreaterThan(originalHeight);
    for (const frame of frames) expect(await frame.evaluate(() => performance.getEntriesByName('authored-focus').length)).toBe(3);
    await expect.poll(() => [...completed]).toEqual(expect.arrayContaining(['/api/agent-targets', '/api/operations/design_list_comments']));
    const picker = page.locator('.canvas-comment-composer .agent-delivery-picker > button');
    await expect(picker).toHaveAttribute('data-tooltip', 'Выбрать тред');
    await expect(submit).toHaveAccessibleName('Сохранить');
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    if (gesture === 'click') {
      expect(nodeId).toBeTruthy();
      expect(new URL(page.url()).searchParams.get('nodeId')).toBe(nodeId);
      expect(completed.has('/api/operations/design_inspect')).toBe(true);
    }
    await page.keyboard.type(' after discovery');
    expect(await textarea.inputValue()).toBe(body + ' after discovery');
    expect(await field.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await page.evaluate(() => performance.getEntriesByName('draft-focusout').length)).toBe(0);
    expect(await page.evaluate(() => performance.getEntriesByName('editor-blur').length)).toBe(0);
    for (const frame of frames) {
      expect(await frame.evaluate(() => performance.getEntriesByName('comment-test-tree').length)).toBe(0);
    }
    await picker.click();
    await page.getByTestId('agent-target-picker').getByRole('radio', { name: /Demo agent/ }).click();
    await expect(submit).toHaveAccessibleName('Отправить');
    await expect(submit).toBeEnabled();
    await expect(textarea).toHaveValue(body + ' after discovery');
    await textarea.focus();
    await page.keyboard.press('Escape');
    await expect(textarea).toHaveCount(0);
    await expect.poll(() => control.evaluate(el => {
      el.focus();
      return el.ownerDocument.activeElement === el && el.ownerDocument.hasFocus();
    })).toBe(true);
  });
}

test('a late pick refines a detached draft without replacing its text or reselecting the frame', async ({ design, page }) => {
  const artboardId = 'artboard-landing-desktop';
  await page.addInitScript(({ previewOrigin }) => {
    window.addEventListener('message', event => {
      if (!event.isTrusted || event.origin !== previewOrigin || event.data?.protocol !== 'helpra-design-preview' ||
          event.data.type !== 'selection' || !event.data.payload?.pickId) return;
      event.stopImmediatePropagation();
      performance.mark('held-selection');
      document.addEventListener('release-selection', () => {
        window.dispatchEvent(new MessageEvent('message', { source: event.source, origin: event.origin, data: event.data }));
      }, { once: true });
    });
  }, { previewOrigin: design.previewOrigin });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const board = page.locator(`article[data-artboard-id="${artboardId}"]`);
  const target = board.frameLocator('iframe').getByRole('button', { name: 'Start your workspace' });
  const nodeId = await target.getAttribute('data-design-id');
  const point = await commentTargetPoint(target);
  if (!nodeId) throw new Error('Missing comment target');
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await page.mouse.click(point.x, point.y);
  const draft = page.getByPlaceholder('Добавить комментарий…');
  await expect(draft).toBeFocused();
  await page.keyboard.type('Retain this draft');
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName('held-selection').length)).toBeGreaterThan(0);
  await page.locator('.workspace').click({ position: { x: 6, y: 6 } });
  await expect(board).not.toHaveClass(/\bactive\b/);
  const submit = page.getByRole('button', { name: saveComment });
  await expect(submit).toBeDisabled();
  await page.evaluate(() => document.dispatchEvent(new Event('release-selection')));
  await expect(submit).toBeEnabled();
  await expect(draft).toHaveValue('Retain this draft');
  await expect(board).not.toHaveClass(/\bactive\b/);
  const created = page.waitForRequest(req => req.url().endsWith('/design_create_comment'));
  await submit.click();
  expect((await created).postDataJSON()).toMatchObject({ target: { artboardId, kind: 'node', nodeId } });
});

test('the draft latency gate detects a 150 ms stall after focus', async ({ design, page }, info) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const preview = page.locator('article.artboard.active iframe').contentFrame();
  const point = await commentTargetPoint(preview.getByRole('button', { name: 'Start your workspace' }));
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await observeDraftInput(page, 'X', 150);
  await page.mouse.click(point.x, point.y);
  await expect(page.getByPlaceholder('Добавить комментарий…')).toHaveValue('X');
  const timing = await draftInputLatency(page);
  await info.attach('input-stall-control-ms', { body: JSON.stringify(timing), contentType: 'application/json' });
  expect(timing.gestureToInput - timing.gestureToFocus).toBeGreaterThanOrEqual(150);
  expect(() => expectInputWithinBudget(timing.gestureToInput)).toThrow('pointerup to trusted input');
});

test('the editor accepts a region comment during an eight-second synchronous preview task', async ({ design, page }, info) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const frame = page.locator('article.artboard.active iframe').contentFrame();
  const control = frame.getByRole('button', { name: 'Start your workspace' });
  const { x, y } = await commentTargetPoint(control);
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 10, y + 18);
  await observeDraftInput(page, 't');
  const started = page.waitForEvent('console', message => message.text() === 'preview CPU task started');
  const work = control.evaluate(() => {
    const start = performance.now();
    console.debug('preview CPU task started');
    // Model synchronous authored layout/JavaScript. A delayed network promise would yield to the editor.
    while (performance.now() - start < 8000) { /* keep the preview renderer occupied */ }
    return { start: performance.timeOrigin + start, end: performance.timeOrigin + performance.now() };
  });
  await started;
  await page.mouse.up();
  const field = page.getByPlaceholder('Добавить комментарий…');
  await expect(field).toHaveValue('t');
  await expectHittableDraft(field);
  await page.keyboard.type('yped while preview was busy');
  const interval = await work;
  const timing = await draftInputLatency(page);
  await info.attach('input-during-preview-task-ms', {
    body: JSON.stringify({ previewDuration: interval.end - interval.start, timeIntoTask: timing.firstInputTime - interval.start, ...timing }),
    contentType: 'application/json',
  });
  expect(timing.firstInputTime).toBeGreaterThanOrEqual(interval.start);
  expect(timing.lastInputTime).toBeLessThan(interval.end);
  expectDraftReady(timing);
  await expect(field).toHaveValue('typed while preview was busy');
});

test('the point fallback stays bound to its original preview and keeps the draft text when replaced', async ({ design, page }) => {
  const artboardId = 'artboard-landing-desktop';
  await page.addInitScript(() => {
    window.addEventListener('message', event => {
      if (event.data?.protocol === 'helpra-design-preview' && event.data.type === 'selection' && event.data.payload.pickId)
        event.stopImmediatePropagation();
    });
  });
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const iframe = page.locator(`article[data-artboard-id="${artboardId}"] [data-preview-layer="current"] iframe`);
  const point = await commentTargetPoint(iframe.contentFrame().getByRole('button', { name: 'Start your workspace' }));
  const original = await iframe.getAttribute('src');
  if (!original) throw new Error('Missing original preview');
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  await page.mouse.click(point.x, point.y);
  const draft = page.getByPlaceholder('Добавить комментарий…');
  await expect(draft).toBeFocused();
  const field = await draft.elementHandle();
  await page.keyboard.type('Hold my text');
  const submit = page.getByRole('button', { name: saveComment });
  await expect(submit).toBeEnabled();
  await appendFile(join(design.projectRoot, 'src/landing.html'), '\n<!-- replace while picking -->\n');
  await expect(iframe).not.toHaveAttribute('src', original);
  await expect(page.locator('.canvas-comment-composer')).toContainText('выберите элемент заново');
  await expect(submit).toBeDisabled();
  await page.keyboard.type(' during replacement');
  expect(await field.evaluate(el => el === document.activeElement)).toBe(true);
  await expect(draft).toHaveValue('Hold my text during replacement');
});
