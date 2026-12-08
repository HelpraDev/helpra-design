import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { canvasNameEditSchema } from '../../src/contracts/canvas-name.js';
import { createComment, commentsSchema, threadSchema } from './comments.js';
import { test, expect, type DesignScenario } from './fixture.js';
import { controlReviewEvents } from './review-events.js';

const boardId = 'artboard-landing-desktop';
type FixtureThread = Awaited<ReturnType<typeof createComment>>;
const endpoint = '**/api/operations/design_list_comments';
const listInput = z.object({
  status: z.enum(['active', 'resolved']).optional(),
  cursor: z.string().optional(),
  threadId: z.string().optional(),
}).passthrough();

function url(design: DesignScenario, thread?: FixtureThread) {
  const location = new URL(design.controlOrigin);
  location.searchParams.set('workingCopyId', design.workingCopyId);
  location.searchParams.set('artboardId', boardId);
  if (thread) location.searchParams.set('threadId', thread.id);
  return location.toString();
}

function archiveThread(original: FixtureThread, index: number, status: FixtureThread['status']): FixtureThread {
  const time = new Date(Date.parse(original.createdAt) + 1000 + index).toISOString();
  const messages = original.messages.map(message => ({ ...message, body: 'Saved discussion ' + index, createdAt: time }));
  return { ...original, id: 'saved-discussion-' + index, status, messages, createdAt: time, updatedAt: time };
}

function saveThread(design: DesignScenario, thread: FixtureThread) {
  return writeFile(join(design.projectRoot, '.system/review/threads', thread.id + '.json'), JSON.stringify(thread));
}

function holdRequest() {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

function renameCanvas(design: DesignScenario, name: string) {
  return design.client.operation('design_rename_canvas', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    canvasId: 'canvas-landing', name,
  }, canvasNameEditSchema);
}

for (const [theme, language, all, resolved, more, reopen, close] of [
  ['dark', 'ru', 'Все комментарии', 'Закрытые', 'Показать ещё', 'Открыть снова', 'Закрыть обсуждение'],
  ['light', 'en', 'All comments', 'Resolved', 'Show more', 'Reopen discussion', 'Resolve discussion'],
] as const) {
  test(`active pages precede the archive and the disclosure follows the ${theme} theme`, async ({ design, page }, info) => {
    const open = await createComment(design, boardId, 'hero-primary-control');
    const addressed = archiveThread(open, 0, 'addressed');
    const archived = Array.from({ length: 213 }, (_, index) => archiveThread(open, index + 1, 'resolved'));
    await Promise.all([addressed, ...archived].map(thread => saveThread(design, thread)));
    await page.addInitScript(({ theme, language }) => {
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', language);
    }, { theme, language });
    if (theme === 'light') await page.emulateMedia({ reducedMotion: 'reduce' });
    const nextActive = holdRequest();
    const firstResolved = holdRequest();
    const requests: string[] = [];
    const anchors = new Map<string, string>();
    await page.route(endpoint, async route => {
      const input = listInput.parse(route.request().postDataJSON());
      requests.push(input.threadId ? 'target' : `${input.status}${input.cursor ? ':next' : ''}`);
      if (input.status === 'active' && input.cursor) await nextActive.held;
      if (input.status === 'resolved' && !input.cursor) await firstResolved.held;
      const response = await route.fetch({ postData: { ...input, ...(input.status === 'active' ? { limit: 1 } : {}) } });
      const { data } = z.object({ data: commentsSchema }).parse(await response.json());
      for (const { thread, anchorStatus } of data.threads) anchors.set(thread.id, anchorStatus.status);
      await route.fulfill({ response });
    });
    try {
      await page.goto(url(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.getByRole('button', { name: all, exact: true }).click();
      const panel = page.getByTestId('discussions-panel');
      const toggle = panel.getByRole('button', { name: resolved + ' 213', exact: true });
      const row = (id: string) => panel.locator(`[data-thread-id="${id}"]`);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(row(addressed.id)).toBeVisible();
      await expect(row(open.id)).toHaveCount(0);
      await expect(panel.locator('.resolved-discussions .discussion-row')).toHaveCount(0);
      await expect.poll(() => requests).toEqual(['active', 'active:next']);

      const visuals = await toggle.evaluate(button => {
        const chevron = button.querySelector('svg');
        const scroller = button.closest('.discussions-scroll');
        const section = button.closest('section');
        const panel = button.closest('aside');
        const row = panel?.querySelector('.discussion-row');
        const time = row?.querySelector('time');
        if (!chevron || !scroller || !section || !panel || !row || !time) throw new Error('Discussion controls are incomplete');
        const style = getComputedStyle(chevron);
        return {
          borderWidths: [button, section, panel, row].map(node => getComputedStyle(node).borderTopWidth),
          shadow: getComputedStyle(button).boxShadow,
          chevron: style.color,
          muted: getComputedStyle(time).color,
          transform: style.transform,
          transition: style.transitionDuration,
          scrollbarButton: getComputedStyle(scroller, '::-webkit-scrollbar-button').display,
          scrollbarTrack: getComputedStyle(scroller, '::-webkit-scrollbar-track').backgroundColor,
          gutter: getComputedStyle(scroller).scrollbarGutter,
        };
      });
      expect(visuals).toMatchObject({
        borderWidths: ['0px', '0px', '0px', '0px'],
        shadow: 'none', chevron: visuals.muted, transform: 'none',
        scrollbarButton: 'none', scrollbarTrack: 'rgba(0, 0, 0, 0)', gutter: 'stable',
      });
      expect(visuals.transition).toBe(theme === 'light' ? '0s' : '0.2s');

      await toggle.focus();
      await toggle.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const controlsId = await toggle.getAttribute('aria-controls');
      expect(controlsId).toBeTruthy();
      const controlled = panel.locator('.helpra-disclosure');
      await expect(controlled).toHaveAttribute('id', controlsId ?? '');
      await expect(toggle).toHaveCSS('outline-width', '1px');
      expect(requests).toEqual(['active', 'active:next']);
      nextActive.release();
      await expect(row(open.id)).toBeVisible();
      await expect.poll(() => requests).toEqual(['active', 'active:next', 'resolved']);
      await expect(panel.getByRole('status')).toBeVisible();
      firstResolved.release();

      const newest = archived.at(-1);
      const secondPageThread = archived.at(-51);
      if (!newest || !secondPageThread) throw new Error('Archive fixture needs two pages');
      await expect(row(newest.id)).toBeVisible();
      await expect.poll(() => toggle.locator('svg').evaluate(icon => getComputedStyle(icon).transform))
        .toBe('matrix(0, 1, -1, 0, 0, 0)');
      await expect(controlled).toHaveCSS('opacity', '1');
      const contrast = await row(newest.id).evaluate(async row => {
        const measured = [...row.querySelectorAll('.comment-author, time, .discussion-row-text, .discussion-row-foot .truncate')];
        const ancestry = measured.map(node => {
          const ancestors = [];
          for (let parent: Element | null = node; parent; parent = parent.parentElement) ancestors.unshift(parent);
          return { node, ancestors };
        });
        const nodes = new Set(ancestry.flatMap(({ ancestors }) => ancestors));
        const animations = [...nodes].flatMap(node => node.getAnimations()).filter(animation =>
          (animation.pending || animation.playState === 'running') && animation.effect?.getComputedTiming().endTime !== Infinity);
        await Promise.allSettled(animations.map(animation => animation.finished));
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const pixel = canvas.getContext('2d', { willReadFrequently: true });
        if (!pixel) throw new Error('Cannot measure composited text colors');
        function luminance(pixel: CanvasRenderingContext2D) {
          const data = pixel.getImageData(0, 0, 1, 1).data;
          return [0.2126, 0.7152, 0.0722].reduce((total, weight, index) => {
            const channel = (data[index] ?? 0) / 255;
            return total + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
          }, 0);
        }
        return ancestry.map(({ node, ancestors }) => {
          const styles = ancestors.map(element => getComputedStyle(element));
          for (const style of styles) {
            pixel.fillStyle = style.backgroundColor;
            pixel.fillRect(0, 0, 1, 1);
          }
          const background = luminance(pixel);
          pixel.fillStyle = getComputedStyle(node).color;
          pixel.fillRect(0, 0, 1, 1);
          const foreground = luminance(pixel);
          const ratio = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
          return { element: node.tagName, ratio, opaque: styles.every(style => style.opacity === '1') };
        });
      });
      await info.attach('archive-text-contrast', { body: JSON.stringify(contrast), contentType: 'application/json' });
      expect(contrast).toHaveLength(4);
      for (const { ratio, opaque } of contrast) {
        expect(ratio).toBeGreaterThanOrEqual(4.5);
        expect(opaque).toBe(true);
      }
      const activeBeforeResolved = await panel.evaluate((container, id) => {
        const active = container.querySelector(`[data-thread-id="${id}"]`);
        const archive = container.querySelector('.resolved-discussions');
        return Boolean(active && archive && active.compareDocumentPosition(archive) & Node.DOCUMENT_POSITION_FOLLOWING);
      }, open.id);
      expect(activeBeforeResolved).toBe(true);
      await panel.screenshot({ path: info.outputPath('expanded-discussions.png') });
      await panel.getByRole('button', { name: more, exact: true }).click();
      await expect(row(secondPageThread.id)).toBeAttached();
      expect(requests).toContain('resolved:next');
      for (const id of [open.id, addressed.id, newest.id, secondPageThread.id]) expect(anchors.get(id)).toBe('exact');

      await toggle.focus();
      await toggle.press('Space');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(row(newest.id)).toBeHidden();
      await toggle.click();
      await expect(row(newest.id)).toBeVisible();
      await row(newest.id).getByRole('button', { name: reopen, exact: true }).click();
      await expect(panel.getByRole('button', { name: resolved + ' 212', exact: true })).toBeVisible();
      await expect(row(newest.id)).toHaveClass(/\bopen\b/);
      await row(newest.id).getByRole('button', { name: close, exact: true }).click();
      await expect(toggle).toBeVisible();
      await expect(row(newest.id)).toHaveClass(/\bresolved\b/);

      await row(secondPageThread.id).locator('.discussion-row-body').click();
      const detail = page.locator('.canvas-thread-popup .thread-detail');
      await expect(detail).toContainText(secondPageThread.messages[0]?.body ?? '');
      await expect(detail.locator('.notice')).toHaveCount(0);
      await expect(page.locator(`.comment-pin[data-thread-id="${secondPageThread.id}"]`)).toBeVisible();
    } finally {
      nextActive.release();
      firstResolved.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`archive collapse keeps its rows through motion and is immediately inert (${reducedMotion})`, async ({ design, page }) => {
    const thread = await createComment(design, boardId);
    await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, status: 'resolved',
    }, threadSchema);
    await page.emulateMedia({ reducedMotion });
    await page.goto(url(design));
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const panel = page.getByTestId('discussions-panel');
    const toggle = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
    const row = panel.locator(`.discussion-row[data-thread-id="${thread.id}"]`);
    const disclosure = panel.locator('.helpra-disclosure');
    await toggle.click();
    await expect(row).toBeVisible();
    await expect(disclosure).toHaveCSS('opacity', '1');

    const collapse = await toggle.evaluate(button => new Promise<{
      first: { inert: boolean; visible: boolean };
      midway: { inert: boolean; visible: boolean; opacity: number; height: number };
      transitions: number;
    }>(resolve => {
      const disclosure = document.getElementById(button.getAttribute('aria-controls') ?? '');
      if (!disclosure) throw new Error('The archive requires a controlled disclosure');
      const sample = () => {
        const row = disclosure.querySelector('.discussion-row');
        return {
          inert: disclosure.inert,
          visible: Boolean(row && getComputedStyle(row).visibility === 'visible'),
          opacity: Number(getComputedStyle(disclosure).opacity),
          height: disclosure.getBoundingClientRect().height,
        };
      };
      const mutating = new MutationObserver(() => {
        if (!disclosure.inert) return;
        mutating.disconnect();
        const first = sample();
        const transitions = disclosure.getAnimations({ subtree: true }).filter(animation => animation instanceof CSSTransition);
        // Hold the transition timeline at its midpoint so the assertion does not depend on CI frame rate.
        for (const transition of transitions) {
          const duration = transition.effect?.getComputedTiming().endTime;
          if (typeof duration !== 'number') continue;
          transition.pause();
          transition.currentTime = duration / 2;
        }
        const midway = sample();
        for (const transition of transitions) transition.finish();
        resolve({ first, midway, transitions: transitions.length });
      });
      mutating.observe(disclosure, { attributes: true, attributeFilter: ['inert'] });
      if (!(button instanceof HTMLButtonElement)) throw new Error('The archive toggle is a button');
      button.click();
    }));
    expect(collapse.first.inert).toBe(true);
    if (reducedMotion === 'reduce') {
      expect(collapse.first.visible).toBe(false);
      expect(collapse.transitions).toBe(0);
    } else {
      expect(collapse.first.visible).toBe(true);
      expect(collapse.midway).toMatchObject({ inert: true, visible: true });
      expect(collapse.midway.height).toBeGreaterThan(0);
      expect(collapse.midway.opacity).toBeGreaterThan(0);
      expect(collapse.midway.opacity).toBeLessThan(1);
    }
    await expect(row).toBeHidden();
  });
}

test('more archived discussions retain keyboard focus through loading and return it to the section on exhaustion', async ({ design, page }) => {
  const seed = await createComment(design, boardId);
  await Promise.all(Array.from({ length: 102 }, (_, index) => saveThread(design, archiveThread(seed, index, 'resolved'))));
  const second = holdRequest();
  let archiveReads = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status === 'resolved' && ++archiveReads === 2) await second.held;
    await route.continue();
  });
  try {
    await page.goto(url(design));
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const panel = page.getByTestId('discussions-panel');
    const toggle = panel.getByRole('button', { name: 'Закрытые 102', exact: true });
    const rows = panel.locator('.resolved-discussions .discussion-row');
    const more = panel.getByRole('button', { name: 'Показать ещё', exact: true });
    await toggle.click();
    await expect(rows).toHaveCount(50);
    await more.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => archiveReads).toBe(2);
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('aria-busy', 'true');
    await expect(more).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Enter');
    second.release();
    await expect(rows).toHaveCount(100);
    await expect(more).toBeFocused();
    await expect(more).not.toHaveAttribute('aria-disabled', 'true');
    expect(archiveReads).toBe(2);

    await page.keyboard.press('Enter');
    await expect(rows).toHaveCount(102);
    await expect(more).toHaveCount(0);
    await expect(toggle).toBeFocused();
    expect(archiveReads).toBe(3);
  } finally {
    second.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('archive paging keeps its focus when a general review update restarts the read', async ({ design, page }) => {
  const seed = await createComment(design);
  await Promise.all(Array.from({ length: 52 }, (_, index) => saveThread(design, archiveThread(seed, index, 'resolved'))));
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const firstContinuation = holdRequest();
  const refreshActive = holdRequest();
  const refreshArchive = holdRequest();
  let continuations = 0;
  let activeReads = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status === 'active' && ++activeReads === 2) await refreshActive.held;
    if (input.status === 'resolved' && input.cursor) {
      if (++continuations === 1) {
        await firstContinuation.held;
        await route.continue().catch(() => {});
        return;
      }
      await refreshArchive.held;
    }
    await route.continue();
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.locator('.comment-list-toggle').click();
    const archive = page.getByTestId('discussions-panel').locator('.resolved-discussions');
    const toggle = archive.getByRole('button', { name: 'Закрытые 52', exact: true });
    const more = archive.getByRole('button', { name: 'Показать ещё', exact: true });
    const rows = archive.locator('.discussion-row');
    await toggle.click();
    await expect(rows).toHaveCount(50);
    await more.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => continuations).toBe(1);

    await emit({ action: 'updated' });
    await expect.poll(() => activeReads).toBe(2);
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('aria-busy', 'true');
    await expect(more).toHaveAttribute('aria-disabled', 'true');
    refreshActive.release();
    await expect.poll(() => continuations).toBe(2);
    await expect(more).toBeFocused();
    refreshArchive.release();
    await expect(rows).toHaveCount(52);
    await expect(more).toHaveCount(0);
    await expect(toggle).toBeFocused();
  } finally {
    firstContinuation.release();
    refreshActive.release();
    refreshArchive.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const { hasActive, focused, title } of [
  { hasActive: true, focused: 'paging', title: 'returns paging focus to the last active row' },
  { hasActive: false, focused: 'paging', title: 'returns paging focus to the panel close button without active rows' },
  { hasActive: true, focused: 'row', title: 'parks focus on its heading when a focused archive row disappears' },
  { hasActive: true, focused: 'heading', title: 'keeps paging available while its heading has focus' },
]) {
  test(`an emptied archive ${title} during the review refresh`, async ({ design, page }) => {
    const seed = await createComment(design);
    const closed = Array.from({ length: 51 }, (_, index) => archiveThread(seed, index, 'resolved'));
    if (hasActive) await createComment(design);
    else closed[0] = { ...seed, status: 'resolved' };
    await Promise.all(closed.map(thread => saveThread(design, thread)));
    const emit = await controlReviewEvents(page, design.workingCopyId);
    const archiveContinuation = holdRequest();
    const activeCompletion = holdRequest();
    let requestedArchiveContinuation = false;
    let requestedActiveCompletion = false;
    let refreshing = false;
    await page.route(endpoint, async route => {
      const input = listInput.parse(route.request().postDataJSON());
      if (input.status === 'resolved' && input.cursor) {
        requestedArchiveContinuation = true;
        await archiveContinuation.held;
        await route.continue().catch(() => {});
        return;
      }
      if (input.status !== 'active' || !refreshing) return route.continue();
      if (!hasActive || input.cursor) {
        requestedActiveCompletion = true;
        await activeCompletion.held;
      }
      const response = await route.fetch({ postData: { ...input, limit: 1 } });
      const { data } = z.object({ data: commentsSchema }).parse(await response.json());
      expect(data.resolvedCount).toBe(0);
      await route.fulfill({ response });
    });
    try {
      await page.goto(url(design));
      await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
      await page.locator('.comment-list-toggle').click();
      const panel = page.getByTestId('discussions-panel');
      const archive = panel.locator('.resolved-discussions');
      const activeButtons = panel.locator('.discussion-row.open .discussion-row-body');
      const more = archive.getByRole('button', { name: 'Показать ещё', exact: true });
      const heading = archive.locator('.resolved-discussions-toggle');
      await expect(heading).toHaveAccessibleName('Закрытые 51');
      await heading.click();
      await expect(archive.locator('.discussion-row')).toHaveCount(50);
      await expect(activeButtons).toHaveCount(hasActive ? 2 : 0);
      await more.focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => requestedArchiveContinuation).toBe(true);
      await expect(more).toBeFocused();
      if (focused === 'heading') await heading.focus();
      if (focused === 'row') {
        const archivedRow = archive.locator('.discussion-row-body').first();
        await archivedRow.focus();
        await expect(archivedRow).toBeFocused();
      }

      await Promise.all(closed.map(thread => design.client.operation('design_delete_comment', {
        workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion,
      }, z.object({ deleted: z.literal(true) }))));
      refreshing = true;
      await emit({ action: 'updated' });
      await expect.poll(() => requestedActiveCompletion).toBe(true);
      await expect(focused === 'paging' ? more : heading).toBeFocused();
      await expect(more).toBeVisible();
      await expect(more).toHaveAttribute('aria-busy', 'true');
      await expect(more).toHaveAttribute('aria-disabled', 'true');
      await expect(heading).toHaveAccessibleName(hasActive ? 'Закрытые 0' : 'Закрытые 51');
      if (hasActive) await expect(archive.locator('.discussion-row')).toHaveCount(0);
      activeCompletion.release();
      await expect(archive).toHaveCount(0);
      await expect(activeButtons).toHaveCount(hasActive ? 2 : 0);
      await expect(hasActive ? activeButtons.last() : panel.getByRole('button', { name: 'Закрыть панель', exact: true })).toBeFocused();
    } finally {
      archiveContinuation.release();
      activeCompletion.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const leaveArchive of [false, true]) {
  test(`keyboard deletion of the only closed discussion ${leaveArchive ? 'keeps the focus the user moved outside' : 'returns focus to the panel close button'}`, async ({ design, page }) => {
    const seed = await createComment(design);
    await saveThread(design, { ...seed, status: 'resolved' });
    const deletion = holdRequest();
    let deleteRequests = 0;
    await page.route('**/api/operations/design_delete_comment', async route => {
      deleteRequests++;
      await deletion.held;
      await route.continue();
    });
    try {
      await page.goto(url(design));
      const outside = page.getByRole('button', { name: 'Все комментарии', exact: true });
      await outside.click();
      const panel = page.getByTestId('discussions-panel');
      const archive = panel.locator('.resolved-discussions');
      const heading = archive.getByRole('button', { name: 'Закрытые 1', exact: true });
      await heading.click();
      const remove = archive.getByRole('button', { name: 'Удалить обсуждение', exact: true });
      await remove.focus();
      await page.keyboard.press('Enter');
      await expect(remove).toBeDisabled();
      await expect.poll(() => deleteRequests).toBe(1);
      await expect(remove).toBeFocused();
      await page.keyboard.press('Enter');
      if (leaveArchive) {
        await outside.focus();
        await expect(outside).toBeFocused();
      }
      deletion.release();
      await expect(archive).toHaveCount(0);
      await expect(leaveArchive ? outside : panel.getByRole('button', { name: 'Закрыть панель', exact: true })).toBeFocused();
      expect(deleteRequests).toBe(1);
    } finally {
      deletion.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const [action, keepsArchive] of [['keyboard', false], ['keyboard', true], ['mouse', true]] as const) {
  test(`${action} reopening ${keepsArchive ? 'focuses the reopened row while the archive remains' : 'focuses the last active row after the archive disappears'}`, async ({ design, page }) => {
    const active = await createComment(design);
    const closed = archiveThread(active, 1, 'resolved');
    const archived = keepsArchive ? [closed, archiveThread(active, 2, 'resolved')] : [closed];
    await Promise.all(archived.map(thread => saveThread(design, thread)));
    const updating = holdRequest();
    await page.route('**/api/operations/design_set_comment_status', async route => {
      await updating.held;
      await route.continue();
    });
    try {
      await page.goto(url(design));
      await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
      const panel = page.getByTestId('discussions-panel');
      const archive = panel.locator('.resolved-discussions');
      await archive.getByRole('button', { name: 'Закрытые ' + archived.length, exact: true }).click();
      const closedRow = archive.locator(`[data-thread-id="${closed.id}"]`);
      const reopen = closedRow.getByRole('button', { name: 'Открыть снова', exact: true });
      if (action === 'mouse') await reopen.click();
      else {
        await reopen.focus();
        await page.keyboard.press('Enter');
      }
      await expect(reopen).toBeDisabled();
      updating.release();
      const activeRows = panel.locator('.discussion-row.open');
      await expect(activeRows).toHaveCount(2);
      await expect(activeRows.first()).toHaveAttribute('data-thread-id', closed.id);
      await expect(activeRows.last()).toHaveAttribute('data-thread-id', active.id);
      await expect(archive).toHaveCount(keepsArchive ? 1 : 0);
      await expect((keepsArchive ? activeRows.first() : activeRows.last()).locator('.discussion-row-body')).toBeFocused();
    } finally {
      updating.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

for (const heldRead of ['active', 'archive'] as const) {
  test(`reopening the last closed discussion waits for the archive outcome during a held ${heldRead} read`, async ({ design, page }) => {
    const active = await createComment(design);
    const nextActive = archiveThread(active, 1, 'open');
    const closed = archiveThread(active, 2, 'resolved');
    await Promise.all([nextActive, closed].map(thread => saveThread(design, thread)));
    if (heldRead === 'active') await saveThread(design, archiveThread(active, 3, 'open'));
    const emit = await controlReviewEvents(page, design.workingCopyId);
    const activePage = holdRequest();
    const activeEnd = holdRequest();
    const archivePage = holdRequest();
    let refreshing = false;
    let activeReads = 0;
    let archiveReads = 0;
    await page.route(endpoint, async route => {
      const input = listInput.parse(route.request().postDataJSON());
      if (!refreshing) return route.continue();
      if (input.status === 'active') {
        activeReads++;
        if (heldRead === 'active') {
          const firstPage = !input.cursor;
          if (activeReads === 2) await activePage.held;
          if (input.cursor && activeReads >= 4) await activeEnd.held;
          const response = await route.fetch({ postData: { ...input, limit: 1 } });
          const { data } = z.object({ data: commentsSchema }).parse(await response.json());
          if (!firstPage) expect(data.resolvedCount).toBe(0);
          return route.fulfill({ response });
        }
      }
      if (input.status === 'resolved') {
        archiveReads++;
        if (archiveReads === 1) await archivePage.held;
      }
      await route.continue();
    });
    try {
      await page.goto(url(design));
      await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
      await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
      const panel = page.getByTestId('discussions-panel');
      const archive = panel.locator('.resolved-discussions');
      const heading = archive.locator('.resolved-discussions-toggle');
      await expect(heading).toHaveAccessibleName('Закрытые 1');
      await heading.click();
      const reopen = archive.getByRole('button', { name: 'Открыть снова', exact: true });
      await expect(reopen).toBeVisible();

      refreshing = true;
      await emit({ action: 'updated' });
      if (heldRead === 'active') await expect.poll(() => activeReads).toBe(2);
      else await expect.poll(() => archiveReads).toBe(1);
      await reopen.focus();
      await page.keyboard.press('Enter');
      const activeRows = panel.locator('.discussion-row.open');
      const moved = panel.locator(`.discussion-row.open[data-thread-id="${closed.id}"]`);
      await expect(moved).toHaveCount(1);
      if (heldRead === 'active') {
        activePage.release();
        await expect.poll(() => activeReads).toBe(4);
        await expect(heading).toHaveAccessibleName('Закрытые 0');
        await expect(heading).toBeFocused();
        activeEnd.release();
      } else {
        await expect(heading).toBeFocused();
        archivePage.release();
      }
      await expect(archive).toHaveCount(0);
      await expect(activeRows).toHaveCount(heldRead === 'active' ? 4 : 3);
      await expect(activeRows.first()).toHaveAttribute('data-thread-id', closed.id);
      await expect(activeRows.last()).toHaveAttribute('data-thread-id', active.id);
      await expect(activeRows.last().locator('.discussion-row-body')).toBeFocused();
    } finally {
      activePage.release();
      activeEnd.release();
      archivePage.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('a failed active continuation dismisses the confirmed empty archive and restores focus', async ({ design, page }) => {
  const oldest = await createComment(design);
  const closed = archiveThread(oldest, 3, 'resolved');
  await Promise.all([archiveThread(oldest, 1, 'open'), archiveThread(oldest, 2, 'open'), closed]
    .map(thread => saveThread(design, thread)));
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const confirmation = holdRequest();
  const failure = holdRequest();
  const retry = holdRequest();
  let refreshing = false;
  let activeReads = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (!refreshing || input.status !== 'active') return route.continue();
    const position = ++activeReads;
    if (position > 4) {
      await retry.held;
      await route.continue().catch(() => {});
      return;
    }
    if (position === 2) await confirmation.held;
    if (position === 4) {
      await failure.held;
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Active page unavailable' } } });
      return;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    if (position === 3) {
      expect(input.cursor).toBeUndefined();
      const { data } = z.object({ data: commentsSchema }).parse(await response.json());
      expect(data.resolvedCount).toBe(0);
      expect(data.nextCursor).toBeTruthy();
    }
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions');
    const heading = archive.locator('.resolved-discussions-toggle');
    await heading.click();
    const reopen = archive.getByRole('button', { name: 'Открыть снова', exact: true });
    await expect(reopen).toBeVisible();
    refreshing = true;
    await emit({ action: 'updated' });
    await expect.poll(() => activeReads).toBe(2);
    await reopen.focus();
    await page.keyboard.press('Enter');
    await expect(panel.locator(`.discussion-row.open[data-thread-id="${closed.id}"]`)).toBeVisible();
    confirmation.release();
    await expect.poll(() => activeReads).toBe(4);
    await expect(heading).toHaveAccessibleName('Закрытые 0');
    await expect(heading).toBeFocused();

    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/design_list_comments') && response.status() === 503),
      Promise.resolve().then(failure.release),
    ]);
    await expect(archive).toHaveCount(0);
    const lastActive = panel.locator('.discussion-row.open').last();
    await expect(lastActive).toHaveAttribute('data-thread-id', oldest.id);
    await expect(lastActive.locator('.discussion-row-body')).toBeFocused();
  } finally {
    confirmation.release();
    failure.release();
    retry.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a confirmed nonempty archive focuses the reopened row before the background archive read finishes', async ({ design, page }) => {
  const active = await createComment(design);
  const reopened = archiveThread(active, 1, 'resolved');
  const remaining = archiveThread(active, 2, 'resolved');
  await Promise.all([reopened, remaining].map(thread => saveThread(design, thread)));
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const activePage = holdRequest();
  const archivePage = holdRequest();
  const reopenResponse = holdRequest();
  let refreshing = false;
  let activeRequested = false;
  let archiveRequested = false;
  let reopenSaved = false;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (!refreshing) return route.continue();
    if (input.status === 'active' && !activeRequested) {
      activeRequested = true;
      await activePage.held;
      const response = await route.fetch();
      const { data } = z.object({ data: commentsSchema }).parse(await response.json());
      expect(data.resolvedCount).toBe(1);
      expect(data.threads.some(({ thread }) => thread.id === reopened.id)).toBe(true);
      return route.fulfill({ response });
    }
    if (input.status === 'resolved') {
      archiveRequested = true;
      await archivePage.held;
    }
    await route.continue();
  });
  await page.route('**/api/operations/design_set_comment_status', async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    reopenSaved = true;
    await reopenResponse.held;
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions');
    const heading = archive.locator('.resolved-discussions-toggle');
    await heading.click();
    const closedRow = archive.locator(`[data-thread-id="${reopened.id}"]`);
    await expect(closedRow).toBeVisible();

    refreshing = true;
    await emit({ action: 'updated' });
    await expect.poll(() => activeRequested).toBe(true);
    await closedRow.getByRole('button', { name: 'Открыть снова', exact: true }).click();
    await expect.poll(() => reopenSaved).toBe(true);
    activePage.release();
    await expect.poll(() => archiveRequested).toBe(true);
    await expect(heading).toHaveAccessibleName('Закрытые 1');
    const moved = panel.locator(`.discussion-row.open[data-thread-id="${reopened.id}"] .discussion-row-body`);
    await expect(moved).toBeFocused();
    await expect(heading).not.toBeFocused();
    reopenResponse.release();
    archivePage.release();
    await expect(archive.locator('.discussion-row')).toHaveCount(1);
    await expect(moved).toBeFocused();
  } finally {
    activePage.release();
    archivePage.release();
    reopenResponse.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a continuation that contains the reopened version updates the count and focus before the archive read', async ({ design, page }) => {
  const active = await createComment(design);
  const newerActive = archiveThread(active, 3, 'open');
  const reopened = archiveThread(active, 2, 'resolved');
  const remaining = archiveThread(active, 1, 'resolved');
  await Promise.all([newerActive, reopened, remaining].map(thread => saveThread(design, thread)));
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const continuation = holdRequest();
  const archivePage = holdRequest();
  let refreshing = false;
  let continuationRequested = false;
  let archiveRequested = false;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (!refreshing) return route.continue();
    if (input.status === 'active') {
      if (input.cursor) {
        continuationRequested = true;
        await continuation.held;
      }
      const response = await route.fetch({ postData: { ...input, limit: input.cursor ? 200 : 1 } });
      if (input.cursor) {
        const { data } = z.object({ data: commentsSchema }).parse(await response.json());
        const thread = data.threads.find(item => item.thread.id === reopened.id)?.thread;
        expect(thread).toMatchObject({ status: 'open', threadVersion: reopened.threadVersion + 1 });
        expect(data.resolvedCount).toBe(1);
      }
      return route.fulfill({ response });
    }
    if (input.status === 'resolved') {
      archiveRequested = true;
      await archivePage.held;
    }
    await route.continue();
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.getByRole('button', { name: 'Все комментарии', exact: true }).click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions');
    const heading = archive.locator('.resolved-discussions-toggle');
    await expect(heading).toHaveAccessibleName('Закрытые 2');
    await heading.click();
    const reopen = archive.locator(`[data-thread-id="${reopened.id}"]`).getByRole('button', { name: 'Открыть снова', exact: true });
    await expect(reopen).toBeVisible();
    refreshing = true;
    await emit({ action: 'updated' });
    await expect.poll(() => continuationRequested).toBe(true);
    await reopen.click();
    const moved = panel.locator(`.discussion-row.open[data-thread-id="${reopened.id}"] .discussion-row-body`);
    await expect(moved).toBeVisible();

    continuation.release();
    await expect.poll(() => archiveRequested).toBe(true);
    await expect(heading).toHaveAccessibleName('Закрытые 1');
    await expect(moved).toBeFocused();
    archivePage.release();
    await expect(archive.locator('.discussion-row')).toHaveCount(1);
    await expect(moved).toBeFocused();
  } finally {
    continuation.release();
    archivePage.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a partially refreshed list shows each reopened discussion only once', async ({ design, page }) => {
  const seed = await createComment(design);
  const older = { ...seed, status: 'resolved' } as const;
  const newest = archiveThread(seed, 1, 'resolved');
  await Promise.all([older, newest].map(thread => saveThread(design, thread)));
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const continuation = holdRequest();
  let refreshing = false;
  let continuationRequested = false;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active' || !refreshing) return route.continue();
    if (input.cursor) {
      continuationRequested = true;
      await continuation.held;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    const { data } = z.object({ data: commentsSchema }).parse(await response.json());
    expect(data.resolvedCount).toBe(0);
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions');
    const row = panel.locator(`[data-thread-id="${newest.id}"]`);
    await archive.getByRole('button', { name: 'Закрытые 2', exact: true }).click();
    await expect(row).toHaveClass(/\bresolved\b/);
    await expect(archive.locator('.discussion-row')).toHaveCount(2);

    await Promise.all([older, newest].map(thread => design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, status: 'open',
    }, threadSchema)));
    refreshing = true;
    await emit({ action: 'updated' });
    await expect.poll(() => continuationRequested).toBe(true);
    await expect(row.filter({ has: page.getByRole('button', { name: 'Закрыть обсуждение' }) })).toBeVisible();
    await expect(row).toHaveCount(1);
    await expect(archive).toBeVisible();
    await expect(archive.locator('.discussion-row')).toHaveCount(0);
    continuation.release();
    await expect(archive).toHaveCount(0);
    await expect(panel.locator('.discussion-row.open')).toHaveCount(2);
  } finally {
    continuation.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('empty active lists, resolved deep links and reopening the only closed discussion', async ({ design, page }) => {
  const active = await createComment(design, boardId, 'hero-primary-control');
  const closed = { ...active, status: 'resolved' as const };
  await saveThread(design, closed);
  await page.goto(url(design));
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  const toggle = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.locator('.discussions-empty')).toHaveCount(0);
  await expect(panel.locator('.discussion-row')).toHaveCount(0);

  await page.goto(url(design, closed));
  const detail = page.locator('.canvas-thread-popup .thread-detail');
  await expect(detail).toBeVisible();
  await expect(detail.locator('.notice')).toHaveCount(0);
  await page.locator('.comment-list-toggle').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const row = panel.locator(`[data-thread-id="${closed.id}"]`);
  const reopen = row.getByRole('button', { name: 'Открыть снова', exact: true });
  await reopen.focus();
  await reopen.press('Space');
  await expect(toggle).toHaveCount(0);
  await expect(row).toHaveClass(/\bopen\b/);
  await expect(row.locator('.discussion-row-body')).toBeFocused();
  await row.getByRole('button', { name: 'Удалить обсуждение', exact: true }).click();
  await expect(panel.locator('.discussions-empty')).toContainText('Пока нет обсуждений');
});

test('a failed archive page leaves the active list and exact count visible and supports retry', async ({ design, page }) => {
  const active = await createComment(design, boardId, 'hero-primary-control');
  const closed = archiveThread(active, 1, 'resolved');
  await saveThread(design, closed);
  const retried = holdRequest();
  let resolvedReads = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status === 'resolved' && ++resolvedReads === 1) {
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Temporary archive failure' } } });
    } else {
      if (input.status === 'resolved') await retried.held;
      await route.continue();
    }
  });
  try {
    await page.goto(url(design));
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions');
    const toggle = archive.getByRole('button', { name: 'Закрытые 1', exact: true });
    await toggle.click();
    await expect(archive.getByText('Temporary archive failure')).toBeVisible();
    await expect(toggle).toBeVisible();
    await expect(panel.locator(`[data-thread-id="${active.id}"]`)).toBeVisible();
    const retry = archive.getByRole('button', { name: 'Повторить', exact: true });
    const button = await retry.elementHandle();
    await retry.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => resolvedReads).toBe(2);
    const busy = archive.locator('button[aria-busy="true"][aria-disabled="true"]');
    await expect(busy).toBeFocused();
    expect(await busy.evaluate((node, original) => node === original, button)).toBe(true);
    retried.release();
    await expect(archive.locator(`[data-thread-id="${closed.id}"]`)).toBeVisible();
    await expect(archive.getByText('Temporary archive failure')).toHaveCount(0);
    await expect(toggle).toBeFocused();
    expect(await button.evaluate(node => node.isConnected)).toBe(false);
    expect(resolvedReads).toBe(2);
  } finally {
    retried.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a fast canvas rename restarts the active list while its second page is pending', async ({ design, page }) => {
  const older = await createComment(design);
  const newer = archiveThread(older, 1, 'open');
  await saveThread(design, newer);
  const firstContinuation = holdRequest();
  let continuations = 0;
  const revisions: string[] = [];
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    const parsed = z.object({ data: commentsSchema }).parse(await response.json());
    if (input.cursor && ++continuations === 1) {
      await firstContinuation.held;
      await route.fulfill({ response }).catch(() => {});
      return;
    }
    revisions.push(parsed.data.contentRevision);
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const row = panel.locator(`[data-thread-id="${older.id}"]`);
    await expect(panel.locator(`[data-thread-id="${newer.id}"]`)).toBeVisible();
    await expect.poll(() => continuations).toBe(1);
    await expect(row).toHaveCount(0);
    const rename = await renameCanvas(design, 'Renamed during active pagination');
    await expect(page.getByTestId('canvas-breadcrumb')).toContainText(rename.name);
    await expect(row).toBeVisible();
    expect(revisions).toEqual([design.contentRevision, rename.contentRevision, rename.contentRevision]);
    firstContinuation.release();
    await expect(panel.locator('.discussion-row')).toHaveCount(2);
  } finally {
    firstContinuation.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('an archive continuation repairs both lists after a missed resolve before its cursor', async ({ design, page }) => {
  const seed = await createComment(design);
  const newest = { ...archiveThread(seed, 100, 'open'), id: seed.id };
  const closed = Array.from({ length: 51 }, (_, index) => archiveThread(seed, index + 1, 'resolved'));
  await Promise.all([newest, ...closed].map(thread => saveThread(design, thread)));
  await controlReviewEvents(page, design.workingCopyId);
  const reads: string[] = [];
  await page.route(endpoint, route => {
    const { status, cursor } = listInput.parse(route.request().postDataJSON());
    if (status) reads.push(cursor ? `${status}:next` : status);
    return route.continue();
  });
  await page.goto(url(design));
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  const heading = panel.locator('.resolved-discussions-toggle');
  const archived = panel.locator('.resolved-discussions .discussion-row');
  await expect(heading).toHaveAccessibleName('Закрытые 51');
  await heading.click();
  await expect(archived).toHaveCount(50);
  expect(reads).toEqual(['active', 'resolved']);

  await design.client.operation('design_set_comment_status', {
    workingCopyId: design.workingCopyId, threadId: newest.id, expectedThreadVersion: newest.threadVersion, status: 'resolved',
  }, threadSchema);
  const more = panel.getByRole('button', { name: 'Показать ещё', exact: true });
  await more.focus();
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => reads[2]).toBe('resolved:next');
  await expect(heading).toHaveAccessibleName('Закрытые 52');
  await expect(archived).toHaveCount(52);
  await expect(archived.first()).toHaveAttribute('data-thread-id', newest.id);
  await expect(panel.locator('.discussion-row.open')).toHaveCount(0);
  expect(reads).toEqual(['active', 'resolved', 'resolved:next', 'active', 'resolved', 'resolved:next']);
});

test('an empty first archive page refreshes active rows after a missed reopen', async ({ design, page }) => {
  const seed = await createComment(design);
  const closed = { ...seed, status: 'resolved' as const };
  await saveThread(design, closed);
  await controlReviewEvents(page, design.workingCopyId);
  const reads: string[] = [];
  await page.route(endpoint, route => {
    const { status } = listInput.parse(route.request().postDataJSON());
    if (status) reads.push(status);
    return route.continue();
  });
  await page.goto(url(design));
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  const archive = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
  await expect(archive).toBeVisible();
  await expect(panel.locator('.discussion-row.open')).toHaveCount(0);
  await design.client.operation('design_set_comment_status', {
    workingCopyId: design.workingCopyId, threadId: closed.id, expectedThreadVersion: closed.threadVersion, status: 'open',
  }, threadSchema);
  await archive.click();
  await expect(panel.locator(`.discussion-row.open[data-thread-id="${closed.id}"]`)).toBeVisible();
  await expect(archive).toHaveCount(0);
  expect(reads).toEqual(['active', 'resolved', 'active']);
});

test('loading the last archive page retains a newly resolved discussion before the old cursor', async ({ design, page }) => {
  const original = await createComment(design);
  const closed = Array.from({ length: 51 }, (_, index) => archiveThread(original, index + 1, 'resolved'));
  const newest = archiveThread(original, 52, 'open');
  await Promise.all([...closed, newest].map(thread => saveThread(design, thread)));
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const reload = holdRequest();
  let archiveReads = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status === 'resolved' && ++archiveReads === 2) await reload.held;
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions');
    const rows = archive.locator('.discussion-row');
    const newestRow = panel.locator(`[data-thread-id="${newest.id}"]`);
    const more = archive.getByRole('button', { name: 'Показать ещё', exact: true });
    await archive.getByRole('button', { name: 'Закрытые 51', exact: true }).click();
    await expect(rows).toHaveCount(50);
    await newestRow.getByRole('button', { name: 'Закрыть обсуждение', exact: true }).click();
    await expect(archive.getByRole('button', { name: 'Закрытые 52', exact: true })).toBeVisible();
    await emit({ action: 'updated' });
    await expect.poll(() => archiveReads).toBe(2);
    const continuation = page.waitForRequest(request => request.url().endsWith('/design_list_comments') &&
      request.postDataJSON().status === 'resolved' && Boolean(request.postDataJSON().cursor));
    await more.click();
    await expect(more).toHaveAttribute('aria-disabled', 'true');
    reload.release();
    expect((await (await continuation).response())?.ok()).toBe(true);
    await expect(rows).toHaveCount(52);
    await expect(newestRow).toHaveClass(/\bresolved\b/);
    await expect(more).toHaveCount(0);
  } finally {
    reload.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a delayed archive recount uses the revision current when it starts', async ({ design, page }) => {
  const active = await createComment(design);
  const closed = archiveThread(active, 1, 'resolved');
  await saveThread(design, closed);
  await page.clock.install();
  const revisions: string[] = [];
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    const response = await route.fetch();
    const parsed = z.object({ data: commentsSchema }).parse(await response.json());
    revisions.push(parsed.data.contentRevision);
    await route.fulfill({ response });
  });
  await page.goto(url(design));
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  const toggle = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
  const reopened = panel.locator(`[data-thread-id="${closed.id}"]`);
  await expect(toggle).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
  await design.client.operation('design_set_comment_status', {
    workingCopyId: design.workingCopyId, threadId: closed.id, status: 'open', expectedThreadVersion: closed.threadVersion,
  }, threadSchema);
  await expect(reopened).toHaveClass(/\bopen\b/);
  await expect(toggle).toBeVisible();
  const rename = await renameCanvas(design, 'Renamed before archive recount');
  await expect(page.getByTestId('canvas-breadcrumb')).toContainText(rename.name);
  expect(revisions).toEqual([design.contentRevision]);
  await page.clock.runFor(120);
  await expect(toggle).toHaveCount(0);
  expect(revisions).toEqual([design.contentRevision, rename.contentRevision]);
});

test('resolving a focused row moves focus to the collapsed archive button', async ({ design, page }) => {
  const active = await createComment(design);
  await page.goto(url(design));
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  const row = panel.locator(`[data-thread-id="${active.id}"]`);
  const close = row.getByRole('button', { name: 'Закрыть обсуждение', exact: true });
  await close.focus();
  await close.press('Enter');
  const archive = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
  await expect(archive).toHaveAttribute('aria-expanded', 'false');
  await expect(archive).toBeFocused();
});

for (const focus of ['collapsed archive', 'open archive', 'outside the panel'] as const) {
  test(`an incoming resolve keeps focus in the right place with ${focus}`, async ({ design, page }) => {
    const active = await createComment(design);
    const open = focus === 'open archive';
    if (open) await saveThread(design, archiveThread(active, 1, 'resolved'));
    const emit = await controlReviewEvents(page, design.workingCopyId);
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    const panelToggle = page.locator('.comment-list-toggle');
    await panelToggle.click();
    const panel = page.getByTestId('discussions-panel');
    if (open) {
      await panel.getByRole('button', { name: 'Закрытые 1', exact: true }).click();
      await expect(panel.locator('.resolved-discussions .discussion-row')).toBeVisible();
    }
    const row = panel.locator(`[data-thread-id="${active.id}"] .discussion-row-body`);
    await row.focus();
    await expect(row).toBeFocused();
    if (focus === 'outside the panel') await panelToggle.focus();
    await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: active.id,
      status: 'resolved', expectedThreadVersion: active.threadVersion,
    }, threadSchema);
    await emit({ action: 'updated', threadId: active.id });
    const heading = panel.getByRole('button', { name: open ? 'Закрытые 2' : 'Закрытые 1', exact: true });
    await expect(heading).toHaveAttribute('aria-expanded', String(open));
    await expect(focus === 'outside the panel' ? panelToggle : open ? row : heading).toBeFocused();
  });
}

test('a delayed resolve event does not add to the count from a newer active page', async ({ design, page }) => {
  const older = await createComment(design);
  const newest = archiveThread(older, 1, 'open');
  await saveThread(design, newest);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const continuation = holdRequest();
  let holdNext = true;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    if (input.cursor && holdNext) {
      holdNext = false;
      await continuation.held;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const activeRow = panel.locator(`.discussion-row.open[data-thread-id="${newest.id}"]`);
    const archive = panel.locator('.resolved-discussions-toggle');
    await expect(activeRow).toBeVisible();
    await expect.poll(() => holdNext).toBe(false);
    const closed = await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: newest.id, status: 'resolved', expectedThreadVersion: newest.threadVersion,
    }, threadSchema);
    await panel.evaluate(node => {
      new MutationObserver(() => {
        if (node.querySelector('.resolved-discussions-toggle')?.textContent?.includes('2')) node.setAttribute('data-double-count', '');
      }).observe(node, { childList: true, characterData: true, subtree: true });
    });
    continuation.release();
    await expect(archive).toHaveAccessibleName('Закрытые 1');
    await emit({ action: 'updated', threadId: closed.id, thread: closed });
    await expect(activeRow).toHaveCount(0);
    await expect(archive).toHaveAccessibleName('Закрытые 1');
    await archive.click();
    await expect(panel.locator(`.discussion-row.resolved[data-thread-id="${newest.id}"]`)).toBeVisible();
    await expect(panel).not.toHaveAttribute('data-double-count');
  } finally {
    continuation.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('resolving a focused first-page row moves focus to the archive immediately after paginated loading', async ({ design, page }) => {
  const older = await createComment(design);
  const latest = archiveThread(older, 1, 'open');
  await saveThread(design, latest);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const recount = holdRequest();
  let initialPages = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    if (++initialPages > 2) await recount.held;
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const first = panel.locator(`[data-thread-id="${latest.id}"] .discussion-row-body`);
    await expect(panel.locator('.discussion-row.open')).toHaveCount(2);
    await first.focus();
    await expect(first).toBeFocused();
    const closed = await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: latest.id, status: 'resolved', expectedThreadVersion: latest.threadVersion,
    }, threadSchema);
    await emit({ action: 'updated', threadId: latest.id, thread: closed });
    const archive = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
    await expect(archive).toBeFocused();
    expect(initialPages).toBe(2);
  } finally {
    recount.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('three replies during active pagination preserve the cursor and the rest of the list', async ({ design, page }) => {
  const seed = await createComment(design);
  const others = Array.from({ length: 4 }, (_, index) => archiveThread(seed, index + 1, 'open'));
  await Promise.all(others.map(thread => saveThread(design, thread)));
  await controlReviewEvents(page, design.workingCopyId);
  let version = seed.threadVersion;
  let replies = 0;
  let firstPages = 0;
  const groupHashes = new Set<string | undefined>();
  const versionHashes = new Set<string | undefined>();
  const hashes = z.object({ data: commentsSchema.extend({
    groupMembershipHash: z.string().optional(), resolvedMembershipHash: z.string().optional(),
  }) });
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    if (!input.cursor) firstPages++;
    else if (replies < 3) {
      const updated = await design.client.operation('design_reply_comment', {
        workingCopyId: design.workingCopyId, threadId: seed.id, expectedThreadVersion: version, body: `Reply ${++replies}`,
      }, threadSchema);
      version = updated.threadVersion;
      expect(updated.status).toBe('open');
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    const { data } = hashes.parse(await response.json());
    groupHashes.add(data.groupMembershipHash);
    versionHashes.add(data.resolvedMembershipHash);
    await route.fulfill({ response });
  });
  await page.goto(url(design));
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  await expect(panel.locator('.discussion-row.open')).toHaveCount(5);
  await expect(page.locator('.global-error')).toHaveCount(0);
  expect(firstPages).toBe(1);
  expect(replies).toBe(3);
  expect(groupHashes.size).toBe(1);
  expect(groupHashes.has(undefined)).toBe(false);
  expect(versionHashes.size).toBe(4);
});

test('a reopened discussion before the cursor is included after restarting active pagination', async ({ design, page }) => {
  const oldest = await createComment(design);
  const newer = archiveThread(oldest, 1, 'open');
  const closed = archiveThread(oldest, 2, 'resolved');
  await Promise.all([saveThread(design, newer), saveThread(design, closed)]);
  await controlReviewEvents(page, design.workingCopyId);
  const hold = holdRequest();
  const listResponse = z.object({ data: commentsSchema.extend({
    resolvedCount: z.number(), resolvedMembershipHash: z.string(),
  }) });
  let heldContinuation = false;
  let initialHash: string | undefined;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    if (input.cursor && !heldContinuation) {
      heldContinuation = true;
      await hold.held;
    }
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    if (!input.cursor && !initialHash) initialHash = listResponse.parse(await response.json()).data.resolvedMembershipHash;
    await route.fulfill({ response });
  });
  try {
    const continuation = page.waitForRequest(request => request.url().endsWith('/design_list_comments') &&
      Boolean(request.postDataJSON().cursor));
    await page.goto(url(design));
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions-toggle');
    await expect(archive).toHaveAccessibleName('Закрытые 1');
    const oldCursor = await continuation;
    await expect(panel.locator('.discussion-row.open')).toHaveAttribute('data-thread-id', newer.id);
    await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: closed.id, expectedThreadVersion: closed.threadVersion, status: 'open',
    }, threadSchema);
    const restarted = page.waitForResponse(response => response.url().endsWith('/design_list_comments') &&
      response.request().postDataJSON().status === 'active' && !response.request().postDataJSON().cursor);
    hold.release();
    const staleBoundary = await oldCursor.response();
    if (!staleBoundary) throw new Error('Expected the continuation response');
    const { data: shifted } = listResponse.parse(await staleBoundary.json());
    expect(shifted.resolvedMembershipHash).not.toBe(initialHash);
    expect(shifted.resolvedCount).toBe(0);
    expect(shifted.threads.map(({ thread }) => thread.id)).toEqual([oldest.id]);
    const { data: fresh } = listResponse.parse(await (await restarted).json());
    expect(fresh.resolvedMembershipHash).toBe(shifted.resolvedMembershipHash);
    expect(fresh.threads[0]?.thread.id).toBe(closed.id);
    await expect(panel.locator('.discussion-row.open')).toHaveCount(3);
    await expect(panel.locator(`.discussion-row.open[data-thread-id="${closed.id}"]`)).toBeVisible();
    await expect(archive).toHaveCount(0);
  } finally {
    hold.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a resolve and reopen between active pages keep the archive count unchanged through delayed events', async ({ design, page }) => {
  const original = await createComment(design);
  const active = { ...archiveThread(original, 2, 'open'), id: original.id };
  const archived = archiveThread(original, 1, 'resolved');
  const oldest = { ...original, id: 'older-open-discussion' };
  await Promise.all([saveThread(design, active), saveThread(design, archived), saveThread(design, oldest)]);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const continuation = holdRequest();
  const recount = holdRequest();
  let reads = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    if (++reads === 2) await continuation.held;
    else if (reads > 2) await recount.held;
    const response = await route.fetch({ postData: { ...input, limit: input.cursor ? 2 : 1 } });
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.locator('.resolved-discussions-toggle');
    const row = (id: string) => panel.locator(`.discussion-row.open[data-thread-id="${id}"]`);
    await expect(row(active.id)).toBeVisible();
    await expect(archive).toHaveAccessibleName('Закрытые 1');
    const closed = await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: active.id, status: 'resolved', expectedThreadVersion: active.threadVersion,
    }, threadSchema);
    const reopened = await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: archived.id, status: 'open', expectedThreadVersion: archived.threadVersion,
    }, threadSchema);
    continuation.release();
    await expect(archive).toHaveAccessibleName('Закрытые 1');
    await expect.poll(() => reads).toBeGreaterThan(2);
    await panel.evaluate(node => {
      new MutationObserver(() => {
        if (node.querySelector('.resolved-discussions-toggle')?.textContent?.includes('2'))
          node.setAttribute('data-double-count', '');
      }).observe(node, { childList: true, characterData: true, subtree: true });
    });
    recount.release();
    await expect(row(archived.id)).toBeVisible();
    await emit({ action: 'updated', threadId: closed.id, thread: closed });
    await expect(row(active.id)).toHaveCount(0);
    await expect(archive).toHaveAccessibleName('Закрытые 1');
    await emit({ action: 'updated', threadId: reopened.id, thread: reopened });
    await archive.click();
    await expect(panel.locator(`.discussion-row.resolved[data-thread-id="${closed.id}"]`)).toBeVisible();
    await expect(archive).toHaveAccessibleName('Закрытые 1');
    await expect(panel).not.toHaveAttribute('data-double-count');
  } finally {
    continuation.release();
    recount.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a click on the empty header gives up list focus even through a subsequent resolve event', async ({ design, page }) => {
  const thread = await createComment(design);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  await page.goto(url(design));
  await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  const row = panel.locator(`[data-thread-id="${thread.id}"] .discussion-row-body`);
  await row.focus();
  await expect(row).toBeFocused();
  const header = page.locator('.app-header');
  const position = { x: 4, y: 4 };
  expect(await header.evaluate((node, point) => {
    const rect = node.getBoundingClientRect();
    return document.elementFromPoint(rect.x + point.x, rect.y + point.y) === node;
  }, position)).toBe(true);
  await header.click({ position });
  await expect(row).not.toBeFocused();
  const closed = await design.client.operation('design_set_comment_status', {
    workingCopyId: design.workingCopyId, threadId: thread.id, status: 'resolved', expectedThreadVersion: thread.threadVersion,
  }, threadSchema);
  await emit({ action: 'updated', threadId: thread.id, thread: closed });
  await expect(panel.getByRole('button', { name: 'Закрытые 1', exact: true })).toBeVisible();
  await expect(panel.locator(':focus')).toHaveCount(0);
});

test('a click on the panel heading gives up list focus through a subsequent resolve event', async ({ design, page }) => {
  const thread = await createComment(design);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  await page.goto(url(design));
  await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
  await page.locator('.comment-list-toggle').click();
  const panel = page.getByTestId('discussions-panel');
  const row = panel.locator(`[data-thread-id="${thread.id}"] .discussion-row-body`);
  await row.focus();
  await expect(row).toBeFocused();
  await panel.getByRole('heading', { level: 2 }).click();
  await expect(page.locator('body')).toBeFocused();

  const closed = await design.client.operation('design_set_comment_status', {
    workingCopyId: design.workingCopyId, threadId: thread.id, status: 'resolved', expectedThreadVersion: thread.threadVersion,
  }, threadSchema);
  await emit({ action: 'updated', threadId: thread.id, thread: closed });
  await expect(panel.getByRole('button', { name: 'Закрытые 1', exact: true })).toBeVisible();
  await expect(page.locator('body')).toBeFocused();
});

test('a focused row still moves to the archive when a count change requires a recount', async ({ design, page }) => {
  const older = await createComment(design);
  const latest = archiveThread(older, 1, 'open');
  const archived = archiveThread(older, 2, 'resolved');
  await Promise.all([saveThread(design, latest), saveThread(design, archived)]);
  const emit = await controlReviewEvents(page, design.workingCopyId);
  const continuation = holdRequest();
  const recount = holdRequest();
  let activeReads = 0;
  await page.route(endpoint, async route => {
    const input = listInput.parse(route.request().postDataJSON());
    if (input.status !== 'active') return route.continue();
    activeReads += 1;
    if (activeReads === 2) await continuation.held;
    if (activeReads > 2) await recount.held;
    const response = await route.fetch({ postData: { ...input, limit: 1 } });
    if (activeReads <= 2) {
      // Without a hash, an earlier page cannot prove the resolved membership of its rows.
      const payload = z.object({ data: commentsSchema }).passthrough().parse(await response.json());
      return route.fulfill({ response, json: { ...payload, data: {
        ...payload.data, resolvedMembershipHash: undefined, groupMembershipHash: undefined,
      } } });
    }
    await route.fulfill({ response });
  });
  try {
    await page.goto(url(design));
    await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
    await page.locator('.comment-list-toggle').click();
    const panel = page.getByTestId('discussions-panel');
    const archive = panel.getByRole('button', { name: 'Закрытые 1', exact: true });
    const focus = panel.locator(`[data-thread-id="${latest.id}"] .discussion-row-body`);
    await expect(archive).toBeVisible();
    await design.client.operation('design_delete_comment', {
      workingCopyId: design.workingCopyId, threadId: archived.id, expectedThreadVersion: archived.threadVersion,
    }, z.object({ deleted: z.literal(true) }));
    continuation.release();
    await expect(panel.locator('.discussion-row.open')).toHaveCount(2);
    await expect(panel.locator('.resolved-discussions-toggle')).toHaveCount(0);
    await focus.focus();

    const closed = await design.client.operation('design_set_comment_status', {
      workingCopyId: design.workingCopyId, threadId: latest.id, status: 'resolved', expectedThreadVersion: latest.threadVersion,
    }, threadSchema);
    await emit({ action: 'updated', threadId: latest.id, thread: closed });
    const neighbor = panel.locator(`[data-thread-id="${older.id}"] .discussion-row-body`);
    await expect(neighbor).toBeFocused();
    await expect.poll(() => activeReads).toBeGreaterThan(2);
    recount.release();
    await expect(archive).toBeFocused();
  } finally {
    continuation.release();
    recount.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('replacing the first archive page drops a row deleted before a general review update', async ({ design, page }) => {
  const original = await createComment(design);
  const closed = Array.from({ length: 60 }, (_, index) => archiveThread(original, index + 1, 'resolved'));
  await Promise.all(closed.map(thread => saveThread(design, thread)));
  const newest = closed.at(-1);
  const replacement = closed.at(-51);
  if (!newest || !replacement) throw new Error('Need enough stored archive rows');
  const emit = await controlReviewEvents(page, design.workingCopyId);
  await page.goto(url(design));
  await expect(page.locator('html')).toHaveAttribute('data-test-review-stream', '');
  await page.locator('.comment-list-toggle').click();
  const archive = page.getByTestId('discussions-panel').locator('.resolved-discussions');
  await archive.getByRole('button', { name: 'Закрытые 60', exact: true }).click();
  const rows = archive.locator('.discussion-row');
  const removedRow = archive.locator(`[data-thread-id="${newest.id}"]`);
  const replacementRow = archive.locator(`[data-thread-id="${replacement.id}"]`);
  await expect(rows).toHaveCount(50);
  await expect(removedRow).toBeVisible();
  await expect(replacementRow).toHaveCount(0);
  await design.client.operation('design_delete_comment', {
    workingCopyId: design.workingCopyId, threadId: newest.id, expectedThreadVersion: newest.threadVersion,
  }, z.object({ deleted: z.literal(true) }));
  await emit({ action: 'updated' });
  await expect(archive.getByRole('button', { name: 'Закрытые 59', exact: true })).toBeVisible();
  await expect(replacementRow).toBeAttached();
  await expect(removedRow).toHaveCount(0);
  await expect(rows).toHaveCount(50);
  await expect(archive.getByRole('button', { name: 'Показать ещё', exact: true })).toBeVisible();
});
