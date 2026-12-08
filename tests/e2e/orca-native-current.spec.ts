import { z } from 'zod';
import { orcaCurrentDeliveryHeader } from '../../src/contracts/orca-browser-context.js';
import { orcaBotHomesFixture, pd } from '../fixtures/orca-bot-homes.js';
import { addCommentToPool, canvasUrl, desktopBoard, openComment, saveComment } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { expect, test } from './fixture.js';

const orca = orcaBotHomesFixture();
const desktop = z.object({ worktrees: z.array(z.looseObject({ bot: z.string().optional() })) });
const home = { id: 'orca_session_id:pd-home', name: pd + ' · Home (native)' };

test.use({
  userAgent: 'Mozilla/5.0 Chrome/140 Electron/36.0',
  orcaCommand: async ({}, use) => use(async (args, signal, kind) => {
    const result = await orca.run(args, signal, kind);
    if (args[0] !== 'worktree') return result;
    return { worktrees: desktop.parse(result).worktrees.filter(worktree => worktree.bot === pd) };
  }),
});

for (const mode of ['single comment', 'comment pool', 'approval rework'] as const) {
  test(`native Orca Current follows the new chat when sending ${mode}`, async ({ page, design }) => {
    Object.assign(orca.state, { origin: design.controlOrigin, copy: design.workingCopyId, pdActiveChat: '', worktreeFocus: pd });
    orca.sent.length = 0;
    orca.bindPage(pd, () => page.url(), undefined, () => page.title());
    const nativeSends: string[] = [];
    await installHost(page, 'dark', 'ru', async payload => {
      nativeSends.push(payload.targetAgentId);
      return { delivered: true };
    }, 'orca', home);
    await page.goto(canvasUrl(design));
    const intercept = mode === 'comment pool' ? '**/api/working-copies/*/canvas-tasks' : '**/api/comments/*/dispatch-agent';
    await page.route(intercept, async route => {
      expect(await route.request().headerValue(orcaCurrentDeliveryHeader)).toBe('1');
      expect(route.request().postDataJSON()).toMatchObject({
        destination: { providerId: 'host', instanceId: 'orca-host', targetRef: home.id },
      });
      orca.state.pdActiveChat = 'pd-review';
      await route.continue();
    }, { times: 1 });

    if (mode === 'approval rework') {
      await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
      await page.getByTestId('approval-quick-rework-' + desktopBoard).click();
      const quick = page.getByTestId('approval-quick-rework-popover');
      const note = quick.getByRole('textbox');
      await expect(quick.locator('.agent-delivery-picker > button')).toBeVisible();
      await note.fill('Проверить адресата переделки');
      await note.press('Enter');
    } else {
      const composer = await openComment(page);
      await expect(composer.locator('.agent-delivery-picker > button')).toHaveAttribute('aria-description', /\(native\)/);
      if (mode === 'single comment') await saveComment(page, composer, 'Проверить адресата комментария', 'send');
      else {
        await composer.getByRole('textbox').fill('Проверить адресата пула');
        await addCommentToPool(page, composer);
        await page.locator('.comment-pool-segment > button').click();
      }
    }
    await expect.poll(() => orca.sent.map(args => args.slice(4, 8))).toEqual([
      ['--to', 'bot:' + pd, '--chat', 'pd-review'],
    ]);
    expect(nativeSends).toEqual([]);
  });
}
