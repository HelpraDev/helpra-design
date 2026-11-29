import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, fileChange } from './fixture.js';
import { applySchema, contextSchema, renderSchema } from './schemas.js';
import { commentsSchema, createComment, threadSchema } from './comments.js';
import { z } from 'zod';
import { writeFile } from 'node:fs/promises';

test('thread versions reject stale agent work; comments survive cache cleanup and service restart without changing source revision', async ({ design }) => {
  const before = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
  const thread = await createComment(design);
  const reply = await design.client.operation('design_reply_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'New requirement while the agent is working.' }, threadSchema);
  expect(reply.threadVersion).toBe(thread.threadVersion + 1);
  await design.agent.failure('design_mark_addressed', { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, contentRevision: before.contentRevision, validationId: 'old-validation', captureIds: [], summary: 'Old work' }, 409, ['thread_conflict']);
  await design.client.failure('design_reply_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Stale reply' }, 409, ['thread_conflict']);
  const after = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
  expect(after.contentRevision).toBe(before.contentRevision);
  const persisted = await readFile(join(design.projectRoot, '.system/review/threads', `${thread.id}.json`), 'utf8');
  expect(JSON.parse(persisted)).toMatchObject({ id: thread.id, status: 'open', threadVersion: reply.threadVersion });
  await rm(join(design.projectRoot, '.system/cache'), { recursive: true, force: true });
  await design.restart();
  const listed = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  const restored = listed.threads.find((item) => item.thread.id === thread.id);
  expect(restored?.thread.messages.map((message) => message.body)).toContain('New requirement while the agent is working.');
  expect(restored?.thread.status).toBe('open');
  expect(listed.contentRevision).toBe(before.contentRevision);
});

test('duplicate node IDs remain ambiguous and missing originals are explicit errors', async ({ design }) => {
  const thread = await createComment(design);
  await design.client.failure('design_screenshot_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, mode: 'original' }, 503, ['original_capture_unavailable']);
  const change = await fileChange(design.projectRoot, 'src/landing.html', (source) => {
    const button = source.match(/<design-button data-design-id="hero-primary"[^>]*>.*?<\/design-button>/)?.[0];
    if (!button) throw new Error('Canonical primary button source was missing');
    return source.replace(button, button + button);
  });
  await design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, changeScope: { kind: 'project' }, changes: [change] }, applySchema);
  await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: thread.target.artboardId }, renderSchema);
  const listed = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  expect(listed.threads.find((item) => item.thread.id === thread.id)?.anchorStatus.status).toBe('ambiguous');
  await design.client.failure('design_screenshot_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, mode: 'current' }, 400, ['anchor_unresolved']);
});

test('external broken source retains labelled stale render and comments record the actually displayed revision', async ({ design }) => {
  const initial = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: 'artboard-app-desktop' }, renderSchema);
  expect(initial.status).toBe('ready');
  const path = join(design.projectRoot, 'src/client.tsx');
  await writeFile(path, (await readFile(path, 'utf8')) + '\nexport const broken = <;\n');
  const changed = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
  expect(changed.contentRevision).not.toBe(initial.contentRevision);
  const stale = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: 'artboard-app-desktop' }, renderSchema);
  expect(stale.status).toBe('stale');
  expect(stale.contentRevision).toBe(initial.contentRevision);
  expect(stale.renderId).toBe(initial.renderId);
  expect(stale.requestedRevision).toBe(changed.contentRevision);
  expect(stale.diagnostics.some((item) => item.code === 'stale_preview')).toBe(true);
  const thread = await design.client.operation('design_create_comment', { workingCopyId: design.workingCopyId, target: { projectId: design.projectId, artboardId: initial.artboardId, kind: 'node', nodeId: 'inbox-title' }, observed: { contentRevision: stale.contentRevision, renderId: stale.renderId, theme: stale.theme, viewport: stale.viewport, scenario: stale.scenario, scroll: { x: 0, y: 0 } }, body: 'This comment is about the last successful preview.' }, threadSchema);
  expect(thread.observed.contentRevision).toBe(initial.contentRevision);
  expect(thread.observed.renderId).toBe(initial.renderId);
});

test('moving and deleting a button keeps its thread; similar markup never silently becomes its target', async ({ design }) => {
  const thread = await createComment(design);
  const moved = await fileChange(design.projectRoot, 'src/layout.css', (content) => content + '\n.actions{transform:translateY(40px)}\n');
  const receipt = await design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, changeScope: { kind: 'project' }, changes: [moved] }, applySchema);
  await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: thread.target.artboardId }, renderSchema);
  const movedThreads = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  expect(movedThreads.threads.find((item) => item.thread.id === thread.id)?.anchorStatus.status).toBe('exact');
  const removed = await fileChange(design.projectRoot, 'src/landing.html', (content) => content.replace(/<design-button data-design-id="hero-primary"[^>]*>.*?<\/design-button>/, ''));
  await design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: receipt.contentRevision, changeScope: { kind: 'project' }, changes: [removed] }, applySchema);
  await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: thread.target.artboardId }, renderSchema);
  const deletedThreads = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  const deleted = deletedThreads.threads.find((item) => item.thread.id === thread.id);
  expect(deleted?.thread.status).toBe('open');
  expect(deleted?.anchorStatus.status).toBe('missing');
  await design.client.failure('design_screenshot_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, mode: 'current' }, 400, ['anchor_unresolved']);
});

test('stable entity keys retain row anchors when the same data is sorted', async ({ design, page }) => {
  const thread = await createComment(design, 'artboard-app-desktop', 'project-row', 'team-atlas');
  const change = await fileChange(design.projectRoot, 'fixtures/default.json', (content) => {
    const fixture = z.object({ state: z.string(), rows: z.array(z.object({ id: z.string(), label: z.string() })) }).parse(JSON.parse(content));
    return JSON.stringify({ ...fixture, rows: [...fixture.rows].reverse() }, null, 2);
  });
  await design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, changeScope: { kind: 'artboard', artboardId: thread.target.artboardId }, changes: [change] }, applySchema);
  const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: thread.target.artboardId }, renderSchema);
  if (!render.previewUrl) throw new Error('Sorted layout did not provide a preview URL');
  await page.goto(render.previewUrl);
  await expect(page.locator('article[data-design-id="project-row"]').last()).toHaveAttribute('data-design-instance', 'team-atlas');
  await expect(page.locator('article[data-design-instance="team-atlas"]')).toContainText('Atlas workspace');
  const listed = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
  const row = listed.threads.find((item) => item.thread.id === thread.id);
  expect(row?.anchorStatus.status).toBe('exact');
  expect(row?.thread.target.instanceId).toBe('team-atlas');
});
