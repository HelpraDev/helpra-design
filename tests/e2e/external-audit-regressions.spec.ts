import { expect, test } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

test('keeps compact Home tabs and Review stable, and scrolls mobile Settings as one page', async () => {
  const fixture = await externalEditorFixture({ tls: true, candidateCount: 14 });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      for (const theme of ['dark', 'light']) {
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.goto(fixture.controlOrigin);
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        const tabs = page.locator('.picker-tabs');
        const projects = tabs.getByRole('tab', { name: /Projects/ });
        const systems = tabs.getByRole('tab', { name: /Design systems/ });
        await expect(projects).toHaveAttribute('aria-selected', 'true');
        const geometry = () => tabs.locator('button').evaluateAll(buttons => buttons.map(button => {
          const bounds = button.getBoundingClientRect();
          return [bounds.x, bounds.width];
        }));
        const bounds = await geometry();
        await expect(tabs.locator('.tab-count').first()).toHaveCSS('min-inline-size', 'auto');
        await systems.click();
        expect(await geometry()).toEqual(bounds);
        await projects.click();
        expect(await geometry()).toEqual(bounds);

        await page.goto(fixture.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: fixture.a.workingCopyId }));
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        const review = page.getByRole('button', { name: 'Review', exact: true });
        await expect(review.locator(':scope > span')).toHaveCount(1);
        await review.click();
        const panel = page.locator('.approvals-panel');
        await expect(panel.locator('.approvals-queue-pos')).toBeVisible();
        const outgoing = await page.evaluate(() => new Promise<{ count: number; changed: boolean }>(resolve => {
          document.querySelector<HTMLButtonElement>('.comment-list-toggle')?.click();
          let count = 0;
          let changed = false;
          function frame() {
            const exit = document.querySelector('.canvas-panel-transition[data-open="false"] > .approvals-panel');
            if (!exit) { resolve({ count, changed }); return; }
            count++;
            changed ||= !exit.querySelector('.approvals-queue-pos') || Boolean(exit.querySelector('.workflow-view-title'));
            requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        }));
        expect(outgoing.count).toBeGreaterThan(1);
        expect(outgoing.changed).toBe(false);

        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(fixture.controlOrigin + '/settings/people');
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await expect(page.getByText('Саша 14', { exact: true })).toBeVisible();
        const nav = page.getByRole('navigation', { name: 'Account settings' });
        await expect(nav.getByRole('link', { name: 'People' })).toHaveAttribute('aria-current', 'page');
        await expect(nav.getByRole('link', { name: 'Devices' })).toHaveCount(0);
        const main = page.locator('.account-content-scroll');
        await expect(main).toHaveCSS('overflow-y', 'visible');
        await expect(page.locator('html')).toHaveCSS('scrollbar-gutter', 'stable both-edges');
        await page.evaluate(() => window.scrollTo({ top: 450, behavior: 'instant' }));
        await expect.poll(() => nav.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(0);
      }
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

test('opens populated overview cards and retains a selected document during a slow load', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fixture.session('admin');
    const { systemId, contentRevision } = await fixture.success('design_create_design_system', { name: 'Reviewable system' }, headers);
    const calm = await fixture.success('design_upsert_ds_doc', {
      systemId, docPath: 'calm-style.md', expectedRevision: contentRevision, markdown: '# Calm style\n\nReview the first paragraph.',
    }, headers);
    await fixture.success('design_upsert_ds_doc', {
      systemId, docPath: 'patterns.md', expectedRevision: calm.contentRevision,
      markdown: '# Interface patterns\n\nThe selected patterns document.\n\n<!--' + 'X'.repeat(200 * 1024) + '-->',
    }, headers);
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      for (const theme of ['dark', 'light']) {
        let release = () => {};
        let intercepted = false;
        const reported = new Promise<void>(resolve => { release = resolve; });
        await page.route(url => url.pathname.endsWith('/docs') && url.searchParams.get('docPath') === 'patterns.md', async route => {
          intercepted = true;
          await reported;
          await route.continue();
        }, { times: 1 });
        await page.goto(fixture.controlOrigin + '/?' + new URLSearchParams({ systemId }));
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        try {
          await expect(page.getByText('Review the first paragraph.')).toBeVisible();
          const rail = page.locator('.ds-nav--overview');
          const patterns = rail.getByRole('button', { name: 'patterns', exact: true });
          await patterns.click();
          await expect.poll(() => intercepted).toBe(true);
          await expect(page.locator('#doc-patterns\\.md').getByText('Loading…')).toBeVisible();
          await expect(patterns).toHaveAttribute('aria-current', 'location');
        } finally { release(); }
        await expect(page.getByText('The selected patterns document.')).toBeVisible();
        await expect(page.locator('.ds-nav--overview [aria-current]')).toHaveText('Interface patterns');
      }
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});
