import { expect, type Locator, type Page } from '@playwright/test';

const transparent = 'rgba(0, 0, 0, 0)';
const left = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().left);
const right = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().right);
export const tokenTableWidths = [761, 820, 900, 1440] as const;
export const longTokenName = 'W'.repeat(32);
export const tokenRevealMask = '.personal-token-reveal input { color: transparent !important; }';

export async function verifyTokenColumns(page: Page, row: Locator) {
  await expect(row).toBeVisible();
  const gaps = await page.getByRole('columnheader').evaluateAll(async headers => {
    await document.fonts.ready;
    const bounds = headers.filter(header => header.textContent?.trim()).map(header => {
      const text = document.createRange();
      text.selectNodeContents(header);
      return text.getBoundingClientRect();
    });
    return bounds.slice(1).map(({ left }, index) => left - (bounds[index]?.right ?? left));
  });
  expect(gaps).toHaveLength(3);
  expect(Math.min(...gaps), 'adjacent column heading text must not overlap').toBeGreaterThanOrEqual(0);
  const prefix = row.locator('code');
  await expect(prefix).toHaveText(/^(?:hdp_|hd_demo_)[\w-]{8}…$/u);
  expect(await prefix.evaluate(element => element.scrollWidth - element.clientWidth), 'the entire prefix must fit').toBe(0);
  await verifyTokenTableFits(page);
}

export async function verifyRevokeFocus(action: Locator) {
  const page = action.page();
  await action.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toBeHidden();
  await expect(action).toBeFocused();
  expect(await action.evaluate(element => element.matches(':focus-visible'))).toBe(true);
  await expect(action).toHaveCSS('box-shadow', /0px 0px 0px 1px$/u);
  await expect(page.getByRole('table').locator('..')).toHaveCSS('overflow-x', 'visible');
  await verifyTokenTableFits(page);
}

async function expectInsideHorizontally(target: Locator, container: Locator, includeText = false) {
  const bounds = await target.evaluate((element, includeText) => {
    if (!includeText) {
      const { left, right } = element.getBoundingClientRect();
      return { left, right };
    }
    const text = document.createRange();
    text.selectNodeContents(element);
    const { left, right } = text.getBoundingClientRect();
    return { left, right };
  }, includeText);
  const { left, right } = await container.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return { left: Math.max(0, bounds.left), right: Math.min(innerWidth, bounds.right) };
  });
  expect(bounds.left).toBeGreaterThanOrEqual(left - 0.5);
  expect(bounds.right).toBeLessThanOrEqual(right + 0.5);
}

export async function verifyLongTokenReveal(secret: Locator) {
  const reveal = secret.page().locator('.personal-token-reveal');
  const message = reveal.getByText(longTokenName, { exact: false });
  await expect(message).toBeVisible();
  await expectInsideHorizontally(message, reveal, true);
  await expectInsideHorizontally(secret, reveal);
}

export async function verifyLongTokenConfirmation(dialog: Locator, cancel: Locator, revoke: Locator) {
  await expect(dialog).toBeVisible();
  for (const button of [cancel, revoke]) {
    await expect(button).toBeInViewport({ ratio: 1 });
    await expectInsideHorizontally(button, dialog);
  }
  await expectInsideHorizontally(dialog.getByText(longTokenName, { exact: false }), dialog, true);
}

export async function verifyStackedTokenDivider(page: Page) {
  const rows = page.getByRole('table').locator('tbody').getByRole('row');
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toBeVisible();
  await expect(rows.last()).toHaveCSS('border-top-width', '1px');
  await expect(rows.last()).toHaveCSS('border-top-style', 'solid');
  await expect(rows.last()).not.toHaveCSS('border-top-color', transparent);
}

async function verifyTokenTableFits(page: Page) {
  for (const surface of [page.getByRole('table').locator('..'), page.locator('html')]) {
    expect(await surface.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  }
}

export async function verifyTokenTable(page: Page, row: Locator, theme: 'dark' | 'light', layout: 'table' | 'stacked' = 'table') {
  const table = page.getByRole('table');
  const wrapper = table.locator('..');
  const heading = page.getByRole('heading', { level: 1 });
  const devices = page.locator('.personal-devices');
  const firstHeading = table.getByRole('columnheader').first();
  const firstCell = row.getByRole('cell').first();
  const action = row.getByRole('button');
  const create = page.locator('.account-heading').getByRole('button');

  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(row).toBeVisible();
  await expect(wrapper).toHaveCSS('border-radius', '0px');
  await expect(wrapper).toHaveCSS('box-shadow', 'none');
  for (const surface of [wrapper, table, row]) {
    await expect(surface).toHaveCSS('background-color', transparent);
    await expect(surface).toHaveCSS('outline-style', 'none');
  }
  for (const surface of [wrapper, table]) await expect(surface).toHaveCSS('border-width', '0px');
  await expect(firstHeading).toHaveCSS('border-bottom-width', '1px');
  await expect(firstHeading).toHaveCSS('padding-inline-start', '0px');
  await expect(firstCell).toHaveCSS('padding-inline-start', '0px');
  await expect(wrapper).toHaveJSProperty('scrollLeft', 0);
  await verifyTokenTableFits(page);

  const headingLeft = await left(heading);
  expect(await left(firstCell.getByText(/\S/u))).toBeCloseTo(headingLeft, 0);
  expect(await left(devices.getByRole('heading'))).toBeCloseTo(headingLeft, 0);
  const actionRight = await right(action);
  expect(await right(devices.getByRole('button').first())).toBeCloseTo(actionRight, 0);
  expect(await right(create)).toBeCloseTo(actionRight, 0);

  const bodyRows = table.locator('tbody').getByRole('row');
  if (layout === 'stacked') {
    for (const index of [1, 2, 3]) {
      const label = await table.getByRole('columnheader').nth(index).innerText();
      expect(await row.getByRole('cell').nth(index).evaluate(element => getComputedStyle(element, '::before').content)).toBe(`"${label}"`);
    }
  } else {
    expect(await left(firstHeading)).toBeCloseTo(headingLeft, 0);
    if (await bodyRows.count() > 1) await expect(bodyRows.first().getByRole('cell').first()).toHaveCSS('border-bottom-width', '1px');
  }
}
