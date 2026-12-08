import { expect, test } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

test('external Home shares its stream with Canvas tabs and delivers membership changes', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const context = await browser.newContext({ locale: 'en-US' });
      const [home, alpha, beta] = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
      const origin = fixture.controlOrigin;
      const directRequests: string[] = [];
      for (const page of [alpha, beta]) {
        page.on('request', request => {
          if (request.url().startsWith(origin + '/api/events?')) directRequests.push(request.url());
        });
      }
      const homeStream = home.waitForResponse(response => response.url().startsWith(origin + '/api/events?') && response.ok());
      await signIn(home, origin, fixtureEmail('designer'), admin.password);
      await homeStream;
      const copies = [fixture.a.workingCopyId, fixture.b.workingCopyId] as const;
      const multiplexed = home.waitForResponse(response => {
        const target = new URL(response.url());
        if (target.origin !== origin || target.pathname !== '/api/events' || !response.ok()) return false;
        const subscribed = target.searchParams.getAll('workingCopyIds');
        return copies.every(copy => subscribed.includes(copy));
      });
      await Promise.all([alpha, beta].map((page, index) => page.goto(origin + '/?' + new URLSearchParams({
        workingCopyId: index === 0 ? copies[0] : copies[1], artboardId: 'artboard-landing-desktop',
      }))));
      await multiplexed;
      await expect(alpha.locator('.canvas-view')).toBeVisible();
      await expect(beta.locator('.canvas-view')).toBeVisible();

      const actor = await fixture.session('admin');
      const revoke = await fixture.raw(`/api/external/admin/projects/${fixture.b.projectKey}/members/${fixture.memberIds.designer}`,
        { ...actor.headers, 'If-Match': '"1"' }, 'DELETE');
      expect(revoke.status).toBe(200);
      await expect(beta).toHaveURL(origin + '/');
      await expect(beta.locator('.home-heading')).toBeFocused();
      await expect(alpha.locator('.canvas-view')).toBeVisible();
      expect(directRequests).toEqual([]);
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});
