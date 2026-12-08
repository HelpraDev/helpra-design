import { readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { inactiveTargetPreferenceTtlMs } from '../../src/service/agent/target-preferences.js';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { orcaBotHomesFixture, pd, designer } from '../fixtures/orca-bot-homes.js';
import { canvasUrl, openComment, saveComment } from './agent-delivery-steps.js';
import { expect, test } from './fixture.js';

const orca = orcaBotHomesFixture();
test.use({ orcaCommand: async ({}, use) => use(orca.run) });

test.beforeEach(async ({ context, design }) => {
  Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId,
    designerScoped: true, designerHomeOnly: true, designerActive: false, pdTabActive: true, worktreeFocus: pd });
  orca.sent.length = 0;
  await atomicProjectWrite(design.stateDir, 'local-ide-bridge.json', JSON.stringify({
    origin: design.controlOrigin, expires: Date.now() + 120_000,
  }), true);
  await context.addInitScript(() => {
    if (window === window.top) localStorage.setItem('helpra.ui.language', 'en');
  });
});

const sessionKey = 'helpra-design:ui-session';
const current = 'Current · ' + pd;

for (const { opener, named } of ['open', 'closed'].flatMap(opener => [false, true].map(named => ({ opener, named })))) {
  test(`an opener-created tab starts in Current when the original is ${opener}${named ? ' and shares its name' : ''}`, async ({ page, design }) => {
    if (named) await page.addInitScript(() => { window.name = 'named-tab'; });
    const url = canvasUrl(design);
    await page.goto(url);
    await page.getByTestId('ide-status-indicator').click();
    const agents = page.getByTestId('ide-picker-popover');
    const pin = agents.getByRole('radio', { name: 'Orca · ' + designer + ' · Home', exact: true });
    await pin.click();
    await expect(pin).toBeChecked();
    const original = await page.evaluate(key => sessionStorage.getItem(key), sessionKey);
    expect(original).toBeTruthy();

    const popup = page.waitForEvent('popup');
    await page.evaluate(() => { window.open('about:blank'); });
    const clone = await popup;
    if (named) await clone.evaluate(() => { window.name = 'named-tab'; });
    expect(await clone.evaluate(key => sessionStorage.getItem(key), sessionKey)).toBe(original);
    if (opener === 'closed') await page.close();
    const discovered = clone.waitForRequest(request => request.method() === 'GET' && request.url().endsWith('/agent-targets'));
    await clone.goto(url);
    expect(await (await discovered).headerValue(uiSessionHeader)).not.toBe(original);
    await clone.getByTestId('ide-status-indicator').click();
    await expect(clone.getByRole('radio', { name: current, exact: true })).toBeChecked();
    if (opener === 'open') await expect(pin).toBeChecked();
  });
}

for (const locks of [true, false]) {
  test(`reload ${locks ? 'retains the pin with' : 'starts in Current without'} Web Locks`, async ({ page, design }) => {
    if (!locks) await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
    await page.goto(canvasUrl(design));
    const indicator = page.getByTestId('ide-status-indicator');
    await indicator.click();
    const agents = page.getByTestId('ide-picker-popover');
    const pin = agents.getByRole('radio', { name: 'Orca · ' + designer + ' · Home', exact: true });
    await pin.click();
    await expect(pin).toBeChecked();
    const original = await page.evaluate(key => sessionStorage.getItem(key), sessionKey);
    const discovered = page.waitForRequest(request => request.method() === 'GET' && request.url().endsWith('/agent-targets'));
    await page.reload();
    const next = await (await discovered).headerValue(uiSessionHeader);
    await indicator.click();
    if (locks) {
      expect(next).toBe(original);
      await expect(pin).toBeChecked();
    } else {
      expect(next).not.toBe(original);
      await expect(agents.getByRole('radio', { name: current, exact: true })).toBeChecked();
    }
  });
}

test('external Chromium follows the focused workspace over another workspace’s active tab', async ({ page, design }) => {
  orca.state.worktreeFocus = designer;
  await page.goto(canvasUrl(design));
  const indicator = page.getByTestId('ide-status-indicator');
  await indicator.click();
  await expect(page.getByRole('radio', { name: 'Current · ' + designer, exact: true })).toBeChecked();
  await indicator.click();
  await saveComment(page, await openComment(page), 'Use the workspace in focus', 'send');
  await expect.poll(() => orca.sent.map(args => args.slice(4, 8))).toEqual([
    ['--to', 'bot:' + designer, '--chat', 'designer-home'],
  ]);
});

for (const storage of ['existing', 'new']) {
  test(`the same UI accepts a lower selection version after a pin in ${storage} format expires`, async ({ page, design }) => {
    await page.goto(canvasUrl(design));
    const trigger = page.getByTestId('ide-status-indicator');
    await trigger.click();
    const agents = page.getByTestId('ide-picker-popover');
    const pin = agents.getByRole('radio', { name: 'Orca · ' + designer + ' · Home', exact: true });
    await pin.click();
    await expect(pin).toBeChecked();
    const directory = path.join(design.stateDir, 'agent-target-preferences');
    const entries = (await readdir(directory)).filter(name => name.endsWith('.json'));
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    if (!entry) throw new Error('Missing target preference');
    const file = path.join(directory, entry);
    if (storage === 'existing') {
      const { epoch, ...previousFormat } = z.looseObject({ epoch: z.uuid() }).parse(JSON.parse(await readFile(file, 'utf8')));
      expect(epoch).toBeTruthy();
      await writeFile(file, JSON.stringify(previousFormat));
      // Load the legacy record as it would appear immediately after upgrading the service.
      await page.reload();
      await trigger.click();
      await expect(pin).toBeChecked();
    }
    const past = (Date.now() - inactiveTargetPreferenceTtlMs - 60_000) / 1_000;
    await utimes(file, past, past);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(agents.getByRole('radio', { name: current, exact: true })).toBeChecked();
    await pin.click();
    await expect(pin).toBeChecked();
  });
}
