import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { desktopBoard, openComment, openPencilComposer } from './agent-delivery-steps.js';
import { threadSchema } from './comments.js';
import { expect, test } from './fixture.js';

test('Cloud saves comments by button and Enter with a stale Orca target and no live targets', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await signIn(page, fixture.controlOrigin, fixtureEmail('designer'), admin.password, 'en');
    const targetsPath = '**/api/working-copies/' + encodeURIComponent(fixture.a.workingCopyId) + '/agent-targets';
    const stale = scopedAgentTargetsSchema.parse({
      schemaVersion: 2, providers: [], targets: [], selectionState: 'stale', requested: true, selectionVersion: 1,
      selectedTarget: { providerId: 'orca', instanceId: 'orca-disconnected', targetRef: 'orca_session_id:fixture' },
    });
    let servedStale = false;
    await page.route(targetsPath, async route => {
      await route.fulfill({ json: { ok: true, data: stale } });
      servedStale = true;
    });
    await page.goto(fixture.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: fixture.a.workingCopyId, artboardId: desktopBoard }));

    for (const [target, method] of [['Start your workspace', 'button'], ['Explore the product', 'Enter']] as const) {
      const form = await openComment(page, target);
      await expect.poll(() => servedStale).toBe(true);
      const input = form.getByRole('textbox');
      const body = 'Save with ' + method;
      await input.fill(body);
      const save = form.getByRole('button', { name: 'Save', exact: true });
      await expect(save).toBeEnabled();
      await expect(form.getByRole('button', { name: /^(Choose thread|Delivery options|Send|Add to pool)$/ })).toHaveCount(0);
      const saved = page.waitForResponse('**/api/operations/design_create_comment');
      if (method === 'Enter') await input.press('Enter');
      else await save.click();
      expect((await saved).ok()).toBe(true);
      const thread = page.locator('.canvas-thread-popup');
      await expect(thread).toContainText(body);
      const delivery = thread.locator('.comment-delivery-actions');
      await expect(delivery.getByRole('button')).toHaveCount(1);
      const reply = 'Reply saved without a connection';
      await thread.getByRole('textbox').fill(reply);
      await delivery.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(thread.locator('.thread-replies')).toContainText(reply);
    }
  } finally { await browser.close(); await fixture.close(); }
});

test('a disconnected Cloud drawing has a plain Save button and saves its snapshot', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
    await signIn(page, fixture.controlOrigin, fixtureEmail('designer'), admin.password, 'en');
    await page.goto(fixture.controlOrigin + '/?' + new URLSearchParams({ workingCopyId: fixture.a.workingCopyId, artboardId: desktopBoard }));
    const form = await openPencilComposer(page);
    const actions = form.locator('.comment-delivery-actions');
    const save = actions.getByRole('button', { name: 'Save', exact: true });
    await expect(actions.getByRole('button')).toHaveCount(1);
    await expect(save).toBeEnabled();
    await expect(actions.locator('.comment-pool-split')).toHaveCount(0);
    const saved = page.waitForResponse('**/api/operations/design_create_comment');
    await save.click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    const thread = threadSchema.parse((await response.json()).data);
    expect(thread.drawingGeometry?.layers[0]?.strokes).toHaveLength(1);
    expect(thread.messages[0]?.attachments?.[0]?.fileName).toBe('drawing.png');
  } finally { await browser.close(); await fixture.close(); }
});
