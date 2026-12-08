import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Locator } from '@playwright/test';

export const focusThemes = ['light', 'dark'] as const;
type FocusTheme = typeof focusThemes[number];
export const fieldFocusColors = { light: 'rgba(147, 108, 88, 0.38)', dark: 'rgba(208, 167, 143, 0.38)' };
const controlFocusColors = { light: 'rgb(130, 120, 115)', dark: 'rgb(158, 146, 139)' };

export async function focusStyles(target: Locator) {
  return target.evaluate(element => {
    const css = getComputedStyle(element);
    return {
      focused: element.matches(':focus'),
      focusVisible: element.matches(':focus-visible'),
      background: css.backgroundColor,
      shadow: css.boxShadow,
      outlineColor: css.outlineColor,
      outlineWidth: css.outlineWidth,
      outlineOffset: css.outlineOffset,
      outlineStyle: css.outlineStyle,
    };
  });
}

export async function captureFocus(target: Locator, theme: FocusTheme, name: string, mask = '') {
  const directory = process.env.HELPRA_FOCUS_CAPTURE_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  const filename = join(directory, `${name}-${theme}`);
  await target.page().screenshot({ path: `${filename}.png`, animations: 'disabled', style: mask });
  await writeFile(`${filename}.json`, JSON.stringify(await focusStyles(target), null, 2) + '\n');
}

export async function expectTabFocus(
  target: Locator, theme: FocusTheme,
  { select = false, name, mask, ringColor }: { select?: boolean; name: string; mask?: string; ringColor?: string },
) {
  await expect(target).toBeVisible();
  await target.press('Shift+Tab');
  await expect(target).not.toBeFocused();
  await target.page().keyboard.press('Tab');
  await expect(target).toBeFocused();

  const color = ringColor ?? (select ? controlFocusColors[theme] : fieldFocusColors[theme]);
  await expect(target).toHaveCSS('box-shadow', `${color} 0px 0px 0px 1px${select ? '' : ' inset'}`);
  const focused = await focusStyles(target);
  expect(focused.focusVisible).toBe(true);
  expect(focused.outlineOffset).toBe(select ? '2px' : '-1px');
  expect(focused.outlineStyle === 'none' || focused.outlineColor === 'rgba(0, 0, 0, 0)').toBe(true);
  await captureFocus(target, theme, name, mask);
}
