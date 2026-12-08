import { expect, type Locator } from '@playwright/test';

// @helpra/ui 0fcc345b, independent of the styles loaded by the application.
export const compactShadows = {
  dark: {
    lift: '0 0.25px 0.5px rgba(0, 0, 0, 0.22), 0 0.5px 1px rgba(0, 0, 0, 0.12)',
    tight: '0 1px 2px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.18)',
    overlay: '0 1px 2px rgba(0, 0, 0, 0.20), 0 4px 12px rgba(0, 0, 0, 0.24)',
    modal: '0 2px 6px rgba(0, 0, 0, 0.22), 0 6px 16px rgba(0, 0, 0, 0.28)',
    fab: '0 1px 2px rgba(0, 0, 0, 0.20), 0 4px 10px rgba(0, 0, 0, 0.25)',
  },
  light: {
    lift: '0 0.5px 0.5px rgba(0, 0, 0, 0.1), 0 1px 1.5px -1px rgba(0, 0, 0, 0.12)',
    tight: '0 1px 2px rgba(0, 0, 0, 0.06), 0 2px 8px rgba(0, 0, 0, 0.09)',
    overlay: '0 1px 2px rgba(0, 0, 0, 0.07), 0 4px 12px rgba(0, 0, 0, 0.1)',
    modal: '0 2px 6px rgba(0, 0, 0, 0.08), 0 6px 16px rgba(0, 0, 0, 0.14)',
    fab: '0 1px 2px rgba(0, 0, 0, 0.08), 0 4px 10px rgba(0, 0, 0, 0.13)',
  },
} as const;

type Theme = keyof typeof compactShadows;
type Elevation = keyof typeof compactShadows.dark;
export const hairlineExpressions = {
  dark: 'color-mix(in srgb, var(--ink) 9%, transparent)',
  light: 'color-mix(in srgb, var(--line) 32%, transparent)',
} as const;

export async function expectCompactPopup(surface: Locator, theme: Theme, elevation: Elevation = 'overlay') {
  await expect(surface).toBeVisible();
  const shadow = await surface.evaluate((element, value) => {
    const probe = element.ownerDocument.createElement('span');
    probe.hidden = true;
    probe.style.boxShadow = value;
    element.ownerDocument.body.append(probe);
    const result = getComputedStyle(probe).boxShadow;
    probe.remove();
    return result;
  }, compactShadows[theme][elevation]);
  await expect(surface).toHaveCSS('box-shadow', shadow);
  for (const side of ['top', 'right', 'bottom', 'left']) {
    await expect(surface).toHaveCSS(`border-${side}-width`, '0px');
    await expect(surface).toHaveCSS(`border-${side}-style`, 'none');
  }
}
