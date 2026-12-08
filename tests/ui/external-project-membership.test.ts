import { expect as ui } from '@playwright/test';
import { expect, test } from 'vitest';
import { adminPath } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { openProjectMemberPicker } from '../fixtures/project-membership-browser.js';

function holdRead() {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

test('blocks Add while candidate recovery is delayed and after it fails', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const { held, release } = holdRead();
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US' });
      const picker = await openProjectMemberPicker(fixture, page, 'en', 1);
      const candidate = picker.dialog.getByRole('radio', { name: /reviewer/ });
      await candidate.check();
      const project = `${fixture.controlOrigin}${adminPath}/projects/${fixture.b.projectKey}`;
      await page.route(`${project}/members/${fixture.memberIds.reviewer}`, route =>
        route.fulfill({ status: 409, json: { error: { code: 'membership_conflict' } } }));
      const candidates = `${project}/candidates?*`;
      await page.route(candidates, async route => {
        await held;
        await route.fulfill({ status: 503, json: { error: { code: 'external_store_unavailable' } } });
      }, { times: 1 });
      const pending = page.waitForRequest(candidates);
      await picker.add.click();
      await pending;
      await ui(picker.conflict).toBeVisible();
      await ui(picker.add).toBeDisabled();
      release();
      await ui(picker.dialog.getByRole('alert')).toHaveCount(2);
      await ui(picker.add).toBeDisabled();

      await picker.search.fill('reviewer');
      await ui(candidate).not.toBeChecked();
      await candidate.check();
      await ui(picker.add).toBeEnabled();
    } finally {
      release();
      await browser.close();
    }
  } finally { await fixture.close(); }
});

test('retains the page-owned dialog when the project disappears even if a candidate read returns old data', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const projects = holdRead();
  try {
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage({ locale: 'en-US' });
      const picker = await openProjectMemberPicker(fixture, page, 'en', 1);
      const candidate = picker.dialog.getByRole('radio', { name: /reviewer/ });
      await candidate.check();
      const owner = (await fixture.session('admin')).headers;
      const { projectKey } = fixture.b;
      const candidates = `${adminPath}/projects/${projectKey}/candidates`;
      const previous = await fixture.raw(candidates, owner);
      expect(previous.status).toBe(200);
      const candidateRoute = `${fixture.controlOrigin}${candidates}?*`;
      await page.route(candidateRoute, route => route.fulfill({ contentType: 'application/json', body: previous.body }));
      await page.route(`${fixture.controlOrigin}${adminPath}/projects?*`, async route => {
        await projects.held;
        await route.continue();
      }, { times: 1 });
      expect(await fixture.store.access({ action: 'setLifecycle', projectKey, version: 1, lifecycle: 'archived', now: Date.now() })).toBe(true);
      const staleCandidates = page.waitForResponse(candidateRoute);
      await picker.add.click();
      expect((await staleCandidates).status()).toBe(200);
      projects.release();
      await ui(picker.section).toHaveCount(0);
      await ui(picker.conflict).toBeVisible();
      await ui(candidate).toHaveCount(0);
      await ui(picker.dialog.getByRole('alert')).toHaveCount(1);
      await ui(picker.add).toBeDisabled();
      await picker.cancel.click();
      await ui(picker.dialog).toHaveCount(0);
    } finally {
      projects.release();
      await browser.close();
    }
  } finally { await fixture.close(); }
});
