import { atomicProjectWrite } from '../../src/project/paths.js';
import { orcaTabMarkerParam } from '../../src/contracts/orca-browser-context.js';
import { designer, orcaBotHomesFixture, pd } from '../fixtures/orca-bot-homes.js';
import { canvasUrl, openComment, saveComment } from './agent-delivery-steps.js';
import { expect, test } from './fixture.js';

const orca = orcaBotHomesFixture();
const sessionKey = 'helpra-design:ui-session';
test.use({ orcaCommand: async ({}, use) => use(orca.run) });

for (const named of [false, true]) {
  for (const closeOriginal of [false, true]) {
    test(`a duplicated ${named ? 'named' : 'ordinary'} Chromium tab starts in Current with the original ${closeOriginal ? 'closed' : 'open'}`, async ({ design, context, page }) => {
      Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, designerScoped: true,
        designerHomeOnly: true, worktreeFocus: pd });
      orca.sent.length = 0;
      await atomicProjectWrite(design.stateDir, 'local-ide-bridge.json', JSON.stringify({
        origin: design.controlOrigin, expires: Date.now() + 120_000,
      }), true);

      let original = page;
      if (named) {
        const opened = page.waitForEvent('popup');
        await page.evaluate(() => { window.open('about:blank', 'named-tab'); });
        original = await opened;
      }
      const url = canvasUrl(design);
      await original.goto(url);
      await original.getByTestId('ide-status-indicator').click();
      const pin = original.getByRole('radio', { name: 'Orca · ' + designer + ' · Home', exact: true });
      await pin.click();
      await expect(pin).toBeChecked();

      const copied = await original.evaluate(() => ({
        storage: Object.entries(sessionStorage),
        history: window.navigation.entries().map(entry => ({ key: entry.key })),
        current: { key: window.navigation.currentEntry?.key },
        name: window.name,
      }));
      const originalSession = copied.storage.find(([key]) => key === sessionKey)?.[1];
      expect(originalSession).toBeTruthy();
      expect(copied.current.key).toBeTruthy();
      if (named) expect(copied.name).toBe('named-tab');
      else expect(copied.name).toMatch(/^helpra-design:tab:/);

      if (closeOriginal) await original.close();
      const clone = await context.newPage();
      await clone.addInitScript(({ storage, history, current }) => {
        if (window !== window.top) return;
        // Chromium Duplicate copies storage and Navigation API entries, but clears the name.
        for (const [key, value] of storage) sessionStorage.setItem(key, value);
        Object.defineProperties(window.navigation, {
          entries: { value: () => history },
          currentEntry: { value: current },
        });
        window.name = '';
      }, copied);

      const pasted = new URL(url);
      pasted.searchParams.set(orcaTabMarkerParam, crypto.randomUUID());
      await clone.goto(pasted.href);
      await clone.getByTestId('ide-status-indicator').click();
      expect(new URL(clone.url()).searchParams.has(orcaTabMarkerParam)).toBe(false);
      expect(original.isClosed()).toBe(closeOriginal);
      const cloneSession = await clone.evaluate(key => sessionStorage.getItem(key), sessionKey);
      expect(cloneSession).toBeTruthy();
      expect(cloneSession).not.toBe(originalSession);
      await expect(clone.getByRole('radio', { name: 'Текущий · ' + pd, exact: true })).toBeChecked();
      if (!closeOriginal) await expect(pin).toBeChecked();
      await clone.keyboard.press('Escape');
      await saveComment(clone, await openComment(clone), 'Send from the duplicated Chromium tab', 'send');
      await expect.poll(() => orca.sent.map(args => args.slice(4, 8))).toEqual([
        ['--to', 'bot:' + pd, '--chat', 'pd-home'],
      ]);
    });
  }
}
