import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { test, expect, fileChange } from './fixture.js';
import { connectMcp, mcpOperation } from './mcp-client.js';
import { commentsSchema, threadSchema } from './comments.js';
import { applySchema, captureSchema, exportSchema, renderSchema, validationSchema, validationLimitations } from './schemas.js';
import { decodeJson, pngDimensions, zipEntries } from './artifact-checks.js';

test('MCP can read, export, validate and address a comment saved before its original capture', async ({ design }) => {
  const workingCopyId = design.workingCopyId;
  const artboardId = 'artboard-landing-desktop';
  const render = await design.client.operation('design_render', { workingCopyId, artboardId }, renderSchema);
  const scope = { kind: 'variant', componentId: 'component-button', variant: 'primary' };
  const rect = { x: 4, y: 8, width: 80, height: 40 };
  const { renderId, contentRevision, theme, scenario, viewport } = render;
  const url = '/api/working-copies/' + workingCopyId + '/comments';
  const input = { target: { projectId: design.projectId, artboardId, kind: 'region', rect, hints: { relativePoint: { x: 15, y: 18 } } },
    observed: { renderId, contentRevision, theme, scenario, viewport, scroll: { x: 0, y: 0 } },
    changeScope: scope, body: 'Increase the corner radius.', captureOriginal: true };
  expect((await design.client.request(url, { ...input, workingCopyId: 'other-copy' })).status).toBe(400);
  const response = await design.client.request(url, input);
  expect(response.status).toBe(200);
  const { data: thread } = z.object({ ok: z.literal(true), data: threadSchema }).parse(await response.json());
  expect(thread.originalCapturePending).toBe(true);
  const ref = { workingCopyId, threadId: thread.id };
  // Export immediately: a pending request is serialized with the same portable PNG as the MCP receipt.
  const archive = await design.client.operation('design_export', { workingCopyId, format: 'source', scope: { kind: 'project' } }, exportSchema);
  const download = archive.files[0];
  if (!download) throw new Error('Missing source archive');
  const files = zipEntries(await design.client.resource(download.resource.url));
  const threadFile = files['.system/review/threads/' + thread.id + '.json'];
  if (!threadFile) throw new Error('Missing portable comment');
  const portable = threadSchema.parse(decodeJson(threadFile));
  expect(portable.originalCapturePending).toBeUndefined();
  expect(portable.originalCapture).toBeDefined();
  const mcp = await connectMcp(design);
  try {
    const { data: list } = await mcpOperation(mcp, 'design_list_comments', ref, commentsSchema);
    const { data: original, content } = await mcpOperation(mcp, 'design_screenshot_comment', { ...ref, mode: 'original' }, captureSchema);
    expect(portable.originalCapture?.sha256).toBe(original.sha256);
    expect(list.threads.map(item => item.thread.originalCapture?.sha256)).toEqual([original.sha256]);
    const image = content.find(item => item.type === 'image')?.data;
    if (!image) throw new Error('Missing original PNG');
    expect(pngDimensions(Buffer.from(image, 'base64'))).toEqual({ width: rect.width, height: rect.height });
    const board = await mcpOperation(mcp, 'design_screenshot_artboard', { workingCopyId, artboardId, annotations: true }, captureSchema);
    expect(board.data.annotations).toEqual([expect.objectContaining({ threadId: thread.id, threadVersion: 1 })]);
    const exported = await mcpOperation(mcp, 'design_export', { workingCopyId, format: 'png', scope: { kind: 'artboards', ids: [artboardId] }, annotations: true }, exportSchema);
    const file = exported.data.files[0];
    if (!file) throw new Error('Missing annotated export');
    expect(pngDimensions(await design.client.resource(file.resource.url)).width).toBe(viewport.width);
    const path = 'components/button/button.css';
    const change = await fileChange(design.projectRoot, path, source => source + '\n.hd-button[data-component-variant="primary"]{border-radius:24px}\n');
    const { data: applied } = await mcpOperation(mcp, 'design_apply_changes', { workingCopyId, operationId: randomUUID(), expectedRevision: contentRevision, changes: [change], changeScope: scope, threadRefs: [{ threadId: thread.id, threadVersion: 1 }] }, applySchema);
    const { data: validation } = await mcpOperation(mcp, 'design_validate', { workingCopyId, contentRevision: applied.contentRevision, scope, visual: true }, validationSchema);
    expect(validation.passed).toBe(true);
    const { data: addressed } = await mcpOperation(mcp, 'design_mark_addressed', { ...ref, expectedThreadVersion: 1, contentRevision: applied.contentRevision, validationId: validation.id, captureIds: validation.captureIds, summary: 'Validated the primary button.', limitations: validationLimitations(validation) }, threadSchema);
    expect(addressed.status).toBe('addressed');
    const evidence = await mcpOperation(mcp, 'design_get_comment_evidence', { ...ref, paths: [path] }, z.object({ validation: validationSchema, diffStatus: z.literal('available'), diff: z.array(z.object({ path: z.string(), afterContent: z.string() })) }));
    expect(evidence.data.validation.id).toBe(validation.id);
    expect(evidence.data.diff).toEqual([{ path, afterContent: change.content }]);
  } finally { await mcp.close(); }
});
