import { renderRecordSchema } from '../../src/contracts/render.js';
import { expect, test } from './fixture.js';
import { canvasUrl, openComment, saveComment, selectCommentDelivery } from './agent-delivery-steps.js';
import { threadSchema } from './comments.js';
import { installHost } from './comment-pool-host.js';
import { connectMcp, mcpOperation } from './mcp-client.js';
import { captureErrors } from './startup-splash-helpers.js';

for (const language of ['ru', 'en'] as const) {
  test(`names MCP and API replies and keeps pool actions in the footer in ${language}`, async ({ design, page }, info) => {
    await installHost(page, language === 'ru' ? 'dark' : 'light', language, async () => ({ delivered: true }));
    const errors = captureErrors(page);
    await page.goto(canvasUrl(design));
    const threadId = await saveComment(page, await openComment(page), 'Human comment');
    const url = canvasUrl(design) + '&threadId=' + threadId;
    const target = { workingCopyId: design.workingCopyId, threadId };
    const mcp = await connectMcp(design);
    try {
      await mcpOperation(mcp, 'design_reply_comment', {
        ...target, expectedThreadVersion: 1, body: 'Named agent reply', authorName: 'Helpra Works Designer',
      }, threadSchema);
      await mcpOperation(mcp, 'design_reply_comment', {
        ...target, expectedThreadVersion: 2, body: 'Agent using its connection name',
      }, threadSchema);
    } finally { await mcp.close(); }
    await design.agent.operation('design_reply_comment', {
      ...target, expectedThreadVersion: 3, body: 'Anonymous agent reply', author: 'human', authorType: 'human',
    }, threadSchema);
    const spoofed = await design.client.operation('design_reply_comment', {
      ...target, expectedThreadVersion: 4, body: 'Human reply with spoofed fields', role: 'agent', authorName: 'Fake agent',
    }, threadSchema);
    expect(spoofed.messages.at(-1)).toMatchObject({ author: 'human' });

    await page.goto(url);
    const detail = page.locator('.canvas-thread-popup .thread-detail');
    const ru = language === 'ru';
    const add = ru ? 'Добавить в пул' : 'Add to pool';
    const queued = ru ? 'В пуле' : 'Queued';
    await expect(detail.locator('.thread-detail-byline strong')).toHaveText(ru ? 'Вы' : 'You');
    await expect(detail.locator('.thread-replies .message-heading strong')).toHaveText([
      'Helpra Works Designer', 'design-acceptance', ru ? 'Агент' : 'Agent', ru ? 'Вы' : 'You',
    ]);
    await expect(detail.locator('.message').getByRole('button', { name: add, exact: true })).toHaveCount(0);
    const footer = detail.locator('footer');
    await footer.locator('.thread-status-actions').getByRole('button', { name: add, exact: true }).click();
    await expect(detail.locator('.thread-primary-message').getByText(queued, { exact: true })).toBeVisible();
    const input = detail.getByRole('textbox');
    await input.fill('Own reply in the pool');
    await selectCommentDelivery(page, footer.locator('.comment-delivery-actions'), ru ? 'В пул' : 'Add to pool');
    await input.press('Enter');
    const own = detail.locator('.thread-replies .message').filter({ hasText: 'Own reply in the pool' });
    await expect(own.locator('.message-heading strong')).toHaveText(ru ? 'Вы' : 'You');
    await expect(own.getByText(queued, { exact: true })).toBeVisible();
    await expect(detail.locator('.message').getByRole('button', { name: add, exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`thread-${language}.png`), animations: 'disabled' });
    expect(errors).toEqual({ consoleErrors: [], pageErrors: [] });
  });
}

test('rejects an agent author hint on local HTTP while preserving MCP and human attribution', async ({ design, request }) => {
  const { workingCopyId, projectId } = design;
  const artboardId = 'artboard-landing-desktop';
  const { renderId, contentRevision, theme, viewport, scenario } = await design.client.operation(
    'design_render', { workingCopyId, artboardId }, renderRecordSchema,
  );
  const create = { workingCopyId, body: 'Attribution control',
    target: { kind: 'region', projectId, artboardId, rect: { x: 20, y: 20, width: 80, height: 60 } },
    observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
  };
  const post = (route: string, data: unknown) => request.post(design.controlOrigin + route, {
    headers: { Authorization: 'Bearer ' + design.token }, data,
  });
  const createRoutes = [
    '/api/working-copies/' + workingCopyId + '/comments',
    '/api/operations/design_create_comment',
  ];
  for (const route of createRoutes) {
    const rejected = await post(route, { ...create, authorType: 'agent' });
    expect(rejected.status()).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'invalid_input', details: { field: 'authorType' } } });
  }
  const saved = await post(createRoutes[0] ?? '', { ...create, authorType: 'human' });
  expect(saved.status()).toBe(200);
  const thread = threadSchema.parse((await saved.json()).data);
  expect(thread.messages[0]?.author).toBe('human');
  const reply = { workingCopyId, threadId: thread.id, expectedThreadVersion: 1, body: 'Attribution reply' };
  const rejected = await post('/api/operations/design_reply_comment', { ...reply, authorType: 'agent' });
  expect(rejected.status()).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { code: 'invalid_input', details: { field: 'authorType' } } });
  const human = await post('/api/operations/design_reply_comment', { ...reply, authorType: 'human' });
  expect(human.status()).toBe(200);
  expect(threadSchema.parse((await human.json()).data).messages.at(-1)?.author).toBe('human');
  const mcp = await connectMcp(design);
  try {
    const agent = await mcpOperation(mcp, 'design_reply_comment', {
      ...reply, expectedThreadVersion: 2, authorType: 'agent', authorName: 'Fixture agent',
    }, threadSchema);
    expect(agent.data.messages.at(-1)).toMatchObject({ author: 'agent', authorName: 'Fixture agent' });
  } finally { await mcp.close(); }
});
