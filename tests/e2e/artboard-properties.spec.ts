import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { artboardSchema } from '../../src/contracts/project.js';
import { expect, test } from './fixture.js';

test('rapid Properties edits update the canvas before saving and persist in order', async ({ page, design }) => {
  const id = 'artboard-landing-desktop';
  const endpoint = '**/api/operations/design_set_artboard_appearance';
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${id}`);
  const frame = page.locator(`article[data-artboard-id="${id}"]`);
  const paper = frame.locator('.artboard-paper');
  await expect(frame).toHaveClass(/\bactive\b/);
  const properties = page.getByRole('button', { name: 'Свойства', exact: true });
  await properties.click();
  const inspector = page.getByTestId('minimal-inspector');
  const width = inspector.getByTestId('inspector-width');
  const height = inspector.getByTestId('inspector-height');
  const radius = inspector.locator('button[data-radius="24"]');
  const fill = inspector.getByRole('combobox', { name: 'Источник фона' });

  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const statuses: number[] = [];
  page.on('response', response => {
    if (response.url().endsWith('/design_set_artboard_appearance')) statuses.push(response.status());
  });
  await page.route(endpoint, async route => {
    await hold;
    await route.continue();
  }, { times: 1 });

  try {
    for (const [label, w, h] of [
      ['Desktop', '1440', '900'], ['Mobile', '390', '844'], ['Modal', '640', '480'], ['Desktop', '1440', '900'],
    ]) {
      await inspector.getByRole('button', { name: label, exact: true }).click({ timeout: 1500 });
      expect(await width.inputValue()).toBe(w);
      expect(await height.inputValue()).toBe(h);
      expect(await paper.evaluate(element => element.getAttribute('style'))).toContain(`width: ${w}px; height: ${h}px`);
    }
    await radius.click();
    await fill.click();
    await page.getByRole('option', { name: 'Токен ДС' }).click();
    await expect(radius).toHaveAttribute('aria-pressed', 'true');
    await expect(paper).toHaveCSS('border-radius', '24px');
    await expect(paper).toHaveAttribute('style', /background: var\(--window[,)]/);
    expect(statuses).toEqual([]);
  } finally {
    release();
  }

  const descriptor = join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const saved = async () => artboardSchema.parse(JSON.parse(await readFile(descriptor, 'utf8')));
  await expect.poll(saved).toMatchObject({
    viewport: { width: 1440, height: 900 }, borderRadius: 24, background: { kind: 'token', token: '--window' },
  });
  await expect.poll(() => statuses).toEqual([200, 200, 200, 200, 200, 200]);
  await expect(page.getByText('Source changed before updating artboard appearance')).toHaveCount(0);

  await page.reload();
  await expect(frame).toHaveClass(/\bactive\b/);
  await properties.click();
  await expect(width).toHaveValue('1440');
  await expect(height).toHaveValue('900');
  await expect(paper).toHaveCSS('width', '1440px');
  await expect(paper).toHaveCSS('height', '900px');
  await expect(paper).toHaveCSS('border-radius', '24px');
  await expect(radius).toHaveAttribute('aria-pressed', 'true');
  await expect(fill).toContainText('Токен ДС');
});

test('independent Properties fields keep their optimistic edits during a pending save', async ({ page, design }) => {
  const id = 'artboard-landing-desktop';
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${id}`);
  const frame = page.locator(`article[data-artboard-id="${id}"]`);
  await expect(frame).toHaveClass(/\bactive\b/);
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const inspector = page.getByTestId('minimal-inspector');
  const statuses: number[] = [];
  page.on('response', response => {
    if (/\/design_set_artboard_(appearance|reference)$/.test(response.url())) statuses.push(response.status());
  });
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/operations/design_set_artboard_appearance', async route => {
    await hold;
    await route.continue();
  }, { times: 1 });

  try {
    for (const [field, value] of [
      ['width', '700'], ['height', '510'], ['x', '15'], ['y', '35'], ['artboard-name', 'Edited artboard'],
    ] as const) {
      const input = inspector.getByTestId(`inspector-${field}`);
      await input.fill(value);
      await input.press('Enter');
      await expect(input).toHaveValue(value);
    }
    await inspector.getByTestId('inspector-reference-toggle').click();
    const note = inspector.getByTestId('inspector-reference-note');
    await note.fill('Reference for component spacing');
    await note.press('Tab');
    await expect(frame.locator('.frame-title')).toHaveText('Edited artboard');
    await expect(frame.locator('.artboard-paper')).toHaveCSS('width', '700px');
    await expect(frame.locator('.artboard-paper')).toHaveCSS('height', '510px');
    await expect(frame).toHaveCSS('left', '15px');
    await expect(frame).toHaveCSS('top', '35px');
    await expect(frame.locator('.artboard-reference-badge')).toBeVisible();
    expect(statuses).toEqual([]);
  } finally {
    release();
  }

  await expect.poll(() => statuses).toEqual([200, 200, 200, 200, 200, 200, 200]);
  const descriptor = join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  expect(artboardSchema.parse(JSON.parse(await readFile(descriptor, 'utf8')))).toMatchObject({
    name: 'Edited artboard', viewport: { width: 700, height: 510 }, position: { x: 15, y: 35 },
    reference: { enabled: true, note: 'Reference for component spacing' },
  });
});

for (const scenario of [
  { rejected: true, field: 'x', value: '275', align: 'По нижнему краю', axis: 'y', optimistic: 44, width: 1120, position: { x: 0, y: 44 } },
  { rejected: true, field: 'width', value: '500', align: 'По правому краю', axis: 'x', optimistic: 1110, width: 1120, position: { x: 490, y: 0 } },
  { rejected: false, field: 'width', value: '500', align: 'По правому краю', axis: 'x', optimistic: 1110, width: 500, position: { x: 1110, y: 0 } },
] as const) {
  test(`queued alignment uses saved coordinates after a ${scenario.rejected ? 'rejected' : 'successful'} ${scenario.field} edit`, async ({ page, design }) => {
    const id = 'artboard-landing-desktop';
    const endpoint = '**/api/operations/design_set_artboard_appearance';
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${id}`);
    const properties = page.getByRole('button', { name: 'Свойства', exact: true });
    await expect(page.locator(`article[data-artboard-id="${id}"]`)).toHaveClass(/\bactive\b/);
    await properties.click();
    const inspector = page.getByTestId('minimal-inspector');
    const field = inspector.getByTestId(`inspector-${scenario.field}`);
    let release = () => {};
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route(endpoint, async route => {
      await hold;
      if (!scenario.rejected) return route.continue();
      await route.fulfill({ status: 409, json: { ok: false, error: { code: 'source_conflict', message: 'Fixture rejected the edit' } } });
    }, { times: 1 });

    const alignment = page.waitForResponse(response => response.url().endsWith('/design_set_artboard_appearance')
      && response.ok() && !(scenario.field in response.request().postDataJSON()));
    try {
      await field.fill(scenario.value);
      await field.press('Enter');
      await expect(field).toHaveValue(scenario.value);
      await inspector.getByRole('button', { name: scenario.align, exact: true }).click();
      await expect(inspector.getByTestId(`inspector-${scenario.axis}`)).toHaveValue(String(scenario.optimistic));
    } finally { release(); }

    const request = (await alignment).request().postDataJSON();
    const descriptor = join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
    expect(artboardSchema.parse(JSON.parse(await readFile(descriptor, 'utf8')))).toMatchObject({
      viewport: { width: scenario.width, height: 800 }, position: scenario.position,
    });
    expect(request).toHaveProperty(scenario.axis, scenario.position[scenario.axis]);
    expect(request).not.toHaveProperty('position');
    expect(request).not.toHaveProperty(scenario.axis === 'x' ? 'y' : 'x');
    await page.reload();
    await properties.click();
    await expect(inspector.getByTestId('inspector-x')).toHaveValue(String(scenario.position.x));
    await expect(inspector.getByTestId('inspector-y')).toHaveValue(String(scenario.position.y));
  });
}

test('reselects a copied live preview after clearing the artboard selection', async ({ page, design }) => {
  const id = 'artboard-landing-desktop';
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${id}`);
  const frame = page.locator(`article[data-artboard-id="${id}"]`);
  await expect(frame.locator('.preview-loading')).toHaveCount(0);
  await frame.getByTestId('artboard-clone-btn').click();
  await expect(page.getByTestId('ghost-artboard')).toBeVisible();
  await page.mouse.click(820, 680);

  const copy = page.getByRole('article', { name: 'Макет landing desktop copy', exact: true });
  const heading = copy.frameLocator('iframe').getByRole('heading', { level: 1 });
  await expect(copy).toHaveClass(/\bactive\b/);
  await expect(heading).toBeVisible();
  await expect(copy.locator('.preview-loading')).toHaveCount(0);
  await page.locator('.workspace').click({ position: { x: 8, y: 8 } });
  await expect(page.locator('article.artboard.active')).toHaveCount(0);
  await heading.click();
  await expect(copy).toHaveClass(/\bactive\b/);
});
