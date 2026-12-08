import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { z } from 'zod';
import { test, expect } from './fixture.js';
import { expectPopupExit } from '../fixtures/popup-exit-motion.js';
import { installHost } from './comment-pool-host.js';
import { desktopId, openCanvas } from './inline-approval-steps.js';
import { requireT3 } from './agent-delivery-steps.js';
import { boardDiscussions, chooseMode, chooseRevisionAgent, png, savedRevision } from './revision-steps.js';

const captureDir = process.env.HELPRA_INLINE_APPROVALS_CAPTURE_DIR;
const composerCaptureDir = process.env.HELPRA_INLINE_COMPOSER_CAPTURE_DIR;

async function captureInline(panel: Locator, name: string, popup = panel) {
  if (!composerCaptureDir) return;
  const page = panel.page();
  const [box, nested] = await Promise.all([panel.boundingBox(), popup.boundingBox()]);
  const viewport = page.viewportSize();
  if (!box || !nested || !viewport) throw new Error('Missing status popover capture bounds');
  const x = Math.max(0, Math.floor(Math.min(box.x, nested.x) - 12));
  const y = Math.max(0, Math.floor(Math.min(box.y, nested.y) - 12));
  const right = Math.min(viewport.width, Math.ceil(Math.max(box.x + box.width, nested.x + nested.width) + 12));
  const bottom = Math.min(viewport.height, Math.ceil(Math.max(box.y + box.height, nested.y + nested.height) + 12));
  await mkdir(composerCaptureDir, { recursive: true });
  await page.screenshot({
    path: join(composerCaptureDir, `item-2060-inline-${name}.png`), clip: { x, y, width: right - x, height: bottom - y },
    animations: 'disabled',
  });
}

async function expectComposerRow(panel: Locator, language: 'ru' | 'en') {
  const footer = panel.locator('.comment-composer-footer');
  const photo = footer.getByTestId('review-attach-button');
  const send = footer.getByRole('button', { name: language === 'ru' ? 'Отправить' : 'Send', exact: true });
  await expect(photo).toHaveText(language === 'ru' ? 'Фото' : 'Photo');
  await expect(send).toBeEnabled();
  await expect(panel.getByRole('checkbox')).toHaveCount(0);
  await expect(panel.locator('.agent-target-label')).toHaveCount(0);
  const buttons = await footer.getByRole('button').evaluateAll(elements => elements.map(element => {
    const { x, y, height, right } = element.getBoundingClientRect();
    return { x, y: Math.round(y + height / 2), right };
  }));
  expect(buttons).toHaveLength(4);
  expect(new Set(buttons.map(button => button.y)).size).toBe(1);
  expect(buttons.every((button, index) => button.x >= (buttons[index - 1]?.right ?? 0))).toBe(true);
  const bounds = await footer.boundingBox();
  if (!bounds) throw new Error('Missing inline composer footer bounds');
  expect(buttons[0]?.x).toBeCloseTo(bounds.x, 0);
  expect(buttons.at(-1)?.right).toBeCloseTo(bounds.x + bounds.width, 0);
}

async function expectFieldFocusRing(field: Locator) {
  await expect(field).toBeFocused();
  const ringColor = await field.evaluate(element => {
    const swatch = document.createElement('span');
    swatch.style.color = 'var(--field-focus-ring)';
    element.parentElement?.append(swatch);
    const color = getComputedStyle(swatch).color;
    swatch.remove();
    return color;
  });
  await expect(field).toHaveCSS('box-shadow', `${ringColor} 0px 0px 0px 1px inset`);
}

async function expectArrowContrast(trigger: Locator) {
  const colors = await trigger.locator('svg').evaluate(async arrow => {
    const button = arrow.parentElement ?? arrow;
    getComputedStyle(button).getPropertyValue('color');
    await Promise.allSettled(button.getAnimations({ subtree: true }).map(animation => animation.finished));
    const layers: string[] = [];
    for (let element = arrow.parentElement; element; element = element.parentElement) {
      layers.unshift(getComputedStyle(element).backgroundColor);
    }
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing canvas context for compositing colors');
    const sample = () => {
      const [red = 0, green = 0, blue = 0, alpha] = context.getImageData(0, 0, 1, 1).data;
      if (alpha !== 255) throw new Error('Composer has no opaque backing surface');
      return [red, green, blue];
    };
    for (const layer of layers) {
      context.fillStyle = layer;
      context.fillRect(0, 0, 1, 1);
    }
    const background = sample();
    context.fillStyle = getComputedStyle(arrow).stroke;
    context.fillRect(0, 0, 1, 1);
    return [background, sample()];
  });
  const luminance = colors.map(color => color.reduce((sum, channel, index) => {
    const value = channel / 255;
    const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return sum + linear * ([0.2126, 0.7152, 0.0722][index] ?? 0);
  }, 0));
  const ratio = (Math.max(...luminance) + 0.05) / (Math.min(...luminance) + 0.05);
  expect(ratio).toBeGreaterThanOrEqual(3);
  return ratio;
}

for (const [theme, language] of [['dark', 'ru'], ['dark', 'en'], ['light', 'ru'], ['light', 'en']] as const) {
  test(`inline rework keeps one row and themed portaled controls in ${theme} ${language}`, async ({ design, page }, info) => {
    await installHost(page, theme, language, async () => ({ delivered: true }));
    const frame = await openCanvas(page, design);
    const chip = frame.locator('.artboard-approval-chip');
    await page.mouse.move(16, 420);
    await page.mouse.wheel(150, 0);
    await chip.click();
    const panel = page.locator('.inline-approval-popover');
    await expect(panel).toBeVisible();
    const [anchor, popup] = await Promise.all([chip.boundingBox(), panel.boundingBox()]);
    if (!anchor || !popup) throw new Error('Missing status popover geometry');
    expect(popup.x).toBeCloseTo(anchor.x, 0);
    const options = panel.locator('.inline-approval-options button');
    for (const option of await options.all()) await expect(option).toHaveCSS('justify-content', /^(flex-|flow-)?start$/);
    await options.filter({ hasText: /На переделку|Needs rework/i }).click();
    const note = panel.getByRole('textbox', { name: language === 'ru' ? 'Что поправить?' : 'What needs changing?' });
    const text = language === 'ru' ? 'Выровнять отступы под заголовком' : 'Align the spacing under the title';
    await note.fill(text);
    await expectFieldFocusRing(note);
    await expect(panel).toHaveCSS('border-top-width', '0px');
    await expect(panel.locator('.inline-approval-secondary')).toHaveCSS('border-top-width', '1px');
    await expectComposerRow(panel, language);
    await page.mouse.move(0, 0);
    if (language === 'ru') await captureInline(panel, `rework-${theme}`);

    const trigger = panel.getByRole('button', { name: language === 'ru' ? 'Способ отправки' : 'Delivery options' });
    const sendContrast = await expectArrowContrast(trigger);
    await trigger.press('ArrowDown');
    const modes = page.getByRole('menu', { name: language === 'ru' ? 'Способ отправки' : 'Delivery options' });
    await expect(modes).toHaveAttribute('data-theme', theme);
    await expect(modes).toHaveCSS('position', 'fixed');
    await expect(modes).toHaveCSS('border-top-width', '0px');
    await expect(modes.getByRole('menuitemradio')).toHaveCount(3);
    await expect(modes.getByRole('menuitemradio', { checked: true })).toBeFocused();
    if (theme === 'light' && language === 'ru') await captureInline(panel, 'send-menu-light', modes);
    await page.keyboard.press('Escape');
    await expect(modes).toBeHidden();
    await expect(trigger).toBeFocused();
    const dot = panel.locator('.ide-status-dot-btn');
    await dot.click();
    const picker = page.getByTestId('agent-target-picker');
    await expect(picker).toBeVisible();
    await expect(picker).toHaveAttribute('data-theme', theme);
    await page.keyboard.press('Escape');
    await expect(dot).toBeFocused();
    await expect(note).toHaveValue(text);
    await trigger.click();
    await modes.getByRole('menuitemradio', { name: language === 'ru' ? 'Только на переделку' : 'Revision only' }).click();
    await expect(panel.getByRole('button', { name: language === 'ru' ? 'Сохранить' : 'Save', exact: true })).toBeEnabled();
    await page.mouse.move(0, 0);
    const saveContrast = await expectArrowContrast(trigger);
    await info.attach('Split arrow contrast', { body: JSON.stringify({ theme, sendContrast, saveContrast }), contentType: 'application/json' });
  });

  test(`Review notes fill the footer and the approved row keeps its badge and menu in ${theme} ${language}`, async ({ design, page }, info) => {
    await page.setViewportSize({ width: 640, height: 800 });
    await installHost(page, theme, language, async () => ({ delivered: true }));
    await openCanvas(page, design);
    await page.getByRole('button', { name: /^(На одобрение|Review)$/ }).click();
    const panel = page.locator('.approvals-panel');
    const actionRow = panel.getByTestId('approvals-active-actions').locator('.approvals-action-row');
    await panel.locator(`[data-approval-item="${desktopId}"] .approval-row-main`).click();
    await actionRow.locator('.approvals-rework-btn').click();
    const footer = panel.getByTestId('approvals-active-actions');
    const composer = footer.locator('.approval-revision-composer');
    const [bounds, textarea, send] = await Promise.all([
      composer.boundingBox(), composer.getByRole('textbox').boundingBox(), composer.locator('button[type=submit]').boundingBox(),
    ]);
    if (!bounds || !textarea || !send) throw new Error('Missing rework form geometry');
    const footerContent = await footer.evaluate(element => {
      const style = getComputedStyle(element);
      return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    });
    expect(bounds.width).toBeCloseTo(footerContent, 0);
    expect(textarea.width).toBeCloseTo(bounds.width, 0);
    expect(send.y).toBeGreaterThan(textarea.y + textarea.height);
    await expect(composer.locator('button[type=submit]')).toBeDisabled();
    await expect(footer.getByRole('checkbox')).toHaveCount(0);
    await expect(actionRow).toHaveCount(0);
    const footerCenters = await composer.locator('.comment-composer-footer button').evaluateAll(buttons =>
      buttons.map(button => Math.round(button.getBoundingClientRect().y + button.getBoundingClientRect().height / 2)));
    expect(footerCenters).toHaveLength(4);
    expect(Math.max(...footerCenters) - Math.min(...footerCenters)).toBeLessThanOrEqual(1);
    const capture = async (state: string) => {
      const file = `review-${state}-${theme}-${language}.png`;
      await panel.screenshot({ path: captureDir ? join(captureDir, file) : info.outputPath(file), animations: 'disabled' });
    };
    await capture('rework');
    await composer.getByRole('textbox').press('Escape');
    await actionRow.locator('.approvals-approve-btn').click();
    const approved = panel.locator('[data-approval-section="approved"]');
    await approved.locator('.approvals-section-toggle').click();
    const selectedRow = approved.locator(`[data-approval-item="${desktopId}"]`);
    const selectedButton = selectedRow.locator('.approval-row-main');
    await selectedButton.click();
    const badge = actionRow.locator('.helpra-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveCSS('align-items', 'center');
    await expect(actionRow.locator('.approvals-rework-btn')).toHaveCount(0);
    await expect(actionRow.getByRole('button')).toHaveCount(1);
    await expect(panel.locator('.approval-delivery-history')).toHaveCount(0);
    await selectedButton.hover();
    await expect(selectedButton).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(selectedRow).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await capture('approved');
    const label = language === 'ru' ? 'Другие действия' : 'More actions';
    const more = actionRow.getByRole('button', { name: label, exact: true });
    await expect(more).toHaveAttribute('data-tooltip', label);
    await expect(panel.locator('[title]')).toHaveCount(0);
    await more.press('ArrowDown');
    const actions = page.getByRole('menu', { name: label, exact: true });
    await expect(actions).toHaveAttribute('data-theme', theme);
    await expect(actions).toHaveCSS('border-top-width', '0px');
    await expect(actions.getByRole('menuitem').first()).toBeFocused();
    const [triggerBounds, menuBounds] = await Promise.all([more.boundingBox(), actions.boundingBox()]);
    if (!triggerBounds || !menuBounds) throw new Error('Missing Review overflow geometry');
    expect(menuBounds.y + menuBounds.height).toBeLessThan(triggerBounds.y);
    const file = `review-overflow-${theme}-${language}.png`;
    await page.screenshot({ path: captureDir ? join(captureDir, file) : info.outputPath(file), animations: 'disabled' });
    await expectPopupExit(actions, '.approvals-menu', { anchored: true });
    await expect(actions).toHaveCount(0);
    await expect(more).toBeFocused();
    await more.press('ArrowDown');
    await expect(actions.getByRole('menuitem').first()).toBeFocused();
    await expectPopupExit(actions, '.approvals-menu', {
      anchored: true,
      moveAnchor: {
        trigger: '.approvals-more-btn[aria-expanded="true"]',
        focusTarget: `[data-approval-item="${desktopId}"] .approval-row-main`,
      },
    });
    await expect(actions).toHaveCount(0);
    await expect(selectedButton).toBeFocused();
    await expect(panel).toBeVisible();
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`inline status note and text menu retain the ${theme} surface`, async ({ design, page }) => {
    await installHost(page, theme, 'ru', async () => ({ delivered: true }));
    const frame = await openCanvas(page, design);
    const chip = frame.locator('.artboard-approval-chip');
    const panel = page.getByRole('dialog', { name: 'Статус одобрения макета' });
    await chip.click();
    await panel.getByRole('button', { name: 'В работе', exact: true }).click();
    await expect(chip).toHaveAttribute('data-approval-status', 'in_progress');
    await chip.click();
    await panel.getByRole('button', { name: 'Заметка…', exact: true }).click();
    const note = panel.getByRole('textbox', { name: 'Заметка к статусу' });
    const text = 'Согласовать текст перед ревью';
    await note.fill(text);
    await expectFieldFocusRing(note);
    await expectComposerRow(panel, 'ru');
    await expect(panel.getByRole('button', { name: 'Снять статус' })).toBeVisible();
    await expect(panel.locator('.inline-approval-secondary')).toHaveCSS('border-top-width', '1px');
    await page.mouse.move(0, 0);
    await captureInline(panel, `note-${theme}`);

    await note.click({ button: 'right' });
    const textMenu = page.locator('.inline-approval-text-menu');
    await expect(textMenu.getByRole('menuitem', { name: /^Вставить / })).toBeFocused();
    await expect(textMenu).toHaveAttribute('data-theme', theme);
    await expect(textMenu).toHaveCSS('position', 'fixed');
    await expect(textMenu).toHaveCSS('border-top-width', '0px');
    await page.keyboard.press('Escape');
    await expect(textMenu).toBeHidden();
    await expect(note).toBeFocused();
    await expect(note).toHaveValue(text);
    await panel.getByRole('button', { name: 'Снять статус' }).click();
    await expect(panel).toBeHidden();
    await expect(chip).not.toHaveAttribute('data-approval-status', 'in_progress');
  });
}

test.describe('inline revision delivery', () => {
  test.use({ t3Enabled: true });

  test('rebases a conflicting inline revision and saves it to the current canvas pool', async ({ design, page }) => {
    await page.addInitScript(() => localStorage.setItem('helpra-design-ui-theme', 'dark'));
    const frame = await openCanvas(page, design);
    const chip = frame.locator('.artboard-approval-chip');
    const panel = page.getByRole('dialog', { name: 'Статус одобрения макета' });
    await chip.click();
    await panel.getByRole('button', { name: 'На переделку', exact: true }).click();
    const note = panel.getByRole('textbox', { name: 'Что поправить?' });
    const draft = 'Выровнять отступы под заголовком';
    await note.fill(draft);
    await chooseRevisionAgent(panel);
    await panel.getByRole('button', { name: 'Способ отправки' }).press('ArrowDown');
    const modes = page.getByRole('menu', { name: 'Способ отправки' });
    await expect(modes.getByRole('menuitemradio', { name: 'Сохранить в пул' })).toBeEnabled();
    await captureInline(panel, 'send-menu-dark', modes);
    await page.keyboard.press('Escape');
    await chooseMode(panel, 'Сохранить в пул');
    await panel.locator('input[type=file]').setInputFiles({ name: 'revision.png', mimeType: 'image/png', buffer: png });
    const photo = panel.getByRole('button', { name: 'Открыть вложение revision.png' });
    await photo.click();
    const preview = page.getByRole('dialog', { name: 'revision.png' });
    await expect(preview).toBeVisible();
    await preview.getByRole('button', { name: 'Закрыть просмотр' }).press('Escape');
    await expect(preview).toBeHidden();
    await expect(photo).toBeFocused();

    await design.client.operation('design_set_artboard_approval', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
      artboardIds: [desktopId], status: 'needs_rework', note: 'Changes from another reviewer',
    }, z.object({ reviewSequence: z.number() }));
    const pool = panel.getByRole('button', { name: 'В пул', exact: true });
    await pool.click();
    await expect(panel.getByRole('alert')).toContainText('Ревизию изменили');
    await expect(note).toHaveValue(draft);
    await expect(photo).toBeVisible();
    expect((await savedRevision(design))?.note).toBe('Changes from another reviewer');
    expect(await boardDiscussions(design)).toEqual([]);

    await pool.click();
    await expect(panel).toBeHidden();
    await expect(page.locator('.comment-pool-segment > button')).toHaveText('1');
    await expect(frame).toHaveClass(/\bactive\b/);
    expect(await savedRevision(design)).toMatchObject({ note: draft, attachmentIds: [expect.any(String)] });
    expect(await boardDiscussions(design)).toHaveLength(1);
    expect(await requireT3(design).sends()).toEqual([]);
  });
});

test('approval menu uses the review surface in both themes', async ({ design, page }) => {
  const frame = await openCanvas(page, design);
  const chip = frame.locator('.artboard-approval-chip');
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  await chip.click();
  await menu.getByRole('button', { name: 'Ожидает одобрения' }).click();
  await expect(menu).toHaveCount(0);
  for (const [theme, surface] of [['dark', 'rgb(42, 42, 42)'], ['light', 'rgb(252, 251, 249)']] as const) {
    await page.evaluate((nextTheme) => {
      document.documentElement.dataset.theme = nextTheme;
    }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(frame.frameLocator('iframe').locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(frame.locator('.artboard-label').getByRole('button', {
      name: /Светлая тема|Тёмная тема|Показать парную тему рядом/,
    })).toHaveCount(0);
    await chip.click();
    await expect(menu).toHaveCSS('background-color', surface);
    await expect(menu).toHaveCSS('border-radius', '13px');
    await expect(menu.getByRole('button', { name: 'Ожидает одобрения' })).toHaveAttribute('aria-current', 'true');
    if (captureDir) {
      await mkdir(captureDir, { recursive: true });
      await page.screenshot({ path: join(captureDir, `inline-status-${theme}.png`), animations: 'disabled' });
    }
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
});

test('artboard context menu aligns approval glyphs and marks the current status on the right in both themes', async ({ design, page }, info) => {
  await design.client.operation('design_set_artboard_approval', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    artboardIds: [desktopId], status: 'pending_approval',
  }, z.object({ reviewSequence: z.number() }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const frame = await openCanvas(page, design);
  const chip = frame.locator('.artboard-approval-chip');
  const inline = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  const menu = page.getByTestId('helpra-context-menu');
  const choices = [
    ['in_progress', 'В работе'], ['pending_approval', 'На одобрение'],
    ['approved', 'Одобрено'], ['needs_rework', 'На переделку'],
  ] as const;
  const glyph = (status: typeof choices[number][0]) => `.approval-glyph--${status} svg`;
  await expect(chip).toHaveAttribute('data-approval-status', 'pending_approval');

  for (const [theme, tint] of [['dark', 'rgb(72, 55, 47)'], ['light', 'rgb(242, 223, 211)']] as const) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await chip.click();
    const referenceGlyphs = await Promise.all(choices.map(([status]) => inline.locator(glyph(status)).evaluate(element => ({
      shape: element.innerHTML, color: getComputedStyle(element).color,
    }))));
    await page.keyboard.press('Escape');
    await expect(inline).toHaveCount(0);

    await frame.locator('.frame-title').click({ button: 'right' });
    await expect(menu).toBeVisible();
    await expect(menu.getByText('Статус одобрения', { exact: true })).toHaveCount(0);
    await expect(menu.getByRole('menuitemradio')).toHaveCount(4);
    const play = menu.getByRole('menuitem', { name: 'Просмотр макета', exact: true });
    const iconAxis = await play.locator('.helpra-context-item-icon svg').evaluate(element => {
      const { x, width } = element.getBoundingClientRect();
      return x + width / 2;
    });
    for (const [index, [status, name]] of choices.entries()) {
      const choice = menu.getByRole('menuitemradio', { name, exact: true });
      const icon = choice.locator(`.helpra-context-item-icon ${glyph(status)}`);
      await expect(icon).toBeVisible();
      const observed = await icon.evaluate(element => {
        const { x, width, right } = element.getBoundingClientRect();
        return { shape: element.innerHTML, color: getComputedStyle(element).color, center: x + width / 2, right };
      });
      expect({ shape: observed.shape, color: observed.color }).toEqual(referenceGlyphs[index]);
      expect(observed.center).toBe(iconAxis);
      const label = await choice.getByText(name, { exact: true }).boundingBox();
      expect(label?.x ?? 0).toBeGreaterThan(observed.right);
    }
    const selected = menu.getByRole('menuitemradio', { checked: true });
    await expect(selected).toHaveCount(1);
    await expect(selected).toHaveText('На одобрение');
    await expect(selected).toHaveCSS('background-color', tint);
    await expect(selected).toHaveCSS('border-top-width', '0px');
    await expect(selected).toHaveCSS('box-shadow', 'none');
    const check = selected.locator('.helpra-context-item-check svg');
    await expect(check).toBeVisible();
    await expect(menu.locator('.helpra-context-item-check')).toHaveCount(1);
    const selectedLabel = await selected.getByText('На одобрение', { exact: true }).boundingBox();
    const checkBounds = await check.boundingBox();
    if (!selectedLabel || !checkBounds) throw new Error('Missing selected status bounds');
    expect(checkBounds.x).toBeGreaterThan(selectedLabel.x + selectedLabel.width);
    await info.attach(`artboard-status-menu-${theme}`, { body: await menu.screenshot(), contentType: 'image/png' });
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }

  await frame.locator('.frame-title').click({ button: 'right' });
  await menu.getByRole('menuitemradio', { name: 'Одобрено', exact: true }).click();
  await expect(chip).toHaveAttribute('data-approval-status', 'approved');
  await frame.locator('.frame-title').click({ button: 'right' });
  await expect(menu.getByRole('menuitemradio', { checked: true })).toHaveText('Одобрено');
});
