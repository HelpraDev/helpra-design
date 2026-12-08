import { expect, type Locator, type Page } from '@playwright/test';
import { verifyCompactAccountControl } from '../fixtures/external-account-browser.js';

export function memberCountStyle(counter: Locator) {
  return counter.evaluate(element => {
    const { color, fontSize, fontWeight, fontVariantNumeric, gap } = getComputedStyle(element);
    return { color, fontSize, fontWeight, fontVariantNumeric, gap };
  });
}

export async function verifyProjectAccessLayout(page: Page, homeStyle: Awaited<ReturnType<typeof memberCountStyle>>) {
  const rows = page.locator('.account-project-row');
  const expanded = page.locator('.account-project-name > button[aria-expanded="true"]');
  const details = page.locator('.account-project-details');
  await expect(expanded).toBeVisible();
  await expect(rows.filter({ has: expanded })).not.toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
  await expect(details).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(rows.locator('.account-project-identity > small')).toHaveCount(0);

  for (const row of await rows.all()) {
    const name = row.locator('.account-project-name > button').first();
    const count = row.getByRole('img');
    await expect(count).toHaveText(/^\d+$/);
    await expect(count.locator('svg.lucide-user')).toHaveAttribute('width', '15');
    expect(await memberCountStyle(count)).toEqual(homeStyle);
    const nameBox = await name.boundingBox();
    const countBox = await count.boundingBox();
    if (!nameBox || !countBox) throw new Error('Missing project name or member count');
    expect(countBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
    expect(countBox.y + countBox.height / 2).toBeCloseTo(nameBox.y + nameBox.height / 2, 0);
  }

  const name = await expanded.boundingBox();
  const git = await details.locator('.project-git').boundingBox();
  const members = await details.locator('.account-section-heading').boundingBox();
  if (!name || !git || !members) throw new Error('Missing expanded project content');
  expect(git.x - name.x).toBe(16);
  expect(members.x).toBe(git.x);
  await verifyCompactAccountControl(details.getByRole('combobox', { name: /^(Branch|Ветка)$/ }));
  await verifyCompactAccountControl(details.getByRole('button', { name: /^(Add|Добавить)$/ }));
  const title = await expanded.innerText();
  const toggle = rows.getByRole('button', { name: title, exact: true });
  await toggle.click();
  await expect(details).toHaveCount(0);
  for (const row of await rows.all()) await expect(row).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
  await expect(rows.getByRole('img')).toHaveCount(await rows.count());
  await toggle.click();
  await expect(details).toBeVisible();
}
