import { mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { OperationInput, OperationName } from '../../src/contracts/operations.js';
import { reviewImageSchema } from '../../src/contracts/review-image.js';
import { createDemoProject } from '../../src/project/demo.js';
import { createService } from '../../src/service/index.js';

const human = { kind: 'human', trustedLocal: true } as const;
const agent = { kind: 'agent', trustedLocal: true } as const;
let directory: string;
let root: string;
let service: Awaited<ReturnType<typeof createService>>;
let workingCopyId: string;
let revision: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-w2-images-'));
  root = path.join(directory, 'project');
  await createDemoProject(root);
  service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0, loopbackAutoAuth: false });
  const project = await service.workspace.openProject({ rootPath: root });
  workingCopyId = project.workingCopyId;
  revision = project.contentRevision;
});
afterEach(async () => {
  await service?.close();
  await rm(directory, { recursive: true, force: true });
});

async function operation<N extends OperationName>(name: N, input: OperationInput<N>) {
  const result = await service.operations.execute(name, input, agent);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}
const artboardId = 'artboard-landing-desktop';
const png = async () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#182838' } }).png().toBuffer();

test('HTTP de-duplicates verified image uploads, signs reads and returns attachments through real stdio MCP', async () => {
  const bytes = await png();
  const image = { fileName: 'rework.png', mimeType: 'image/png' as const, base64: bytes.toString('base64') };
  const upload = (payload: object) => fetch(`${service.controlOrigin}/api/projects/${workingCopyId}/review-attachments`, {
    method: 'POST', headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const first = await upload(image);
  expect(first.status).toBe(200);
  const record = reviewImageSchema.parse((await first.json()).data);
  const second = await upload({ ...image, fileName: 'same-bytes.png' });
  expect(reviewImageSchema.parse((await second.json()).data).id).toBe(record.id);
  expect((await upload({ ...image, mimeType: 'image/webp' })).status).toBe(400);
  expect((await readdir(path.join(root, '.system/review/attachments'))).sort()).toEqual([`${record.sha256}.png`, `${record.id}.json`].sort());
  expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(revision);
  const response = await fetch(service.controlOrigin + record.url);
  expect(response.status).toBe(200);
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  expect((await fetch(service.controlOrigin + record.url + '0')).status).toBe(403);

  const patch = await fetch(`${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/${artboardId}/approval`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: revision, status: 'needs_rework', attachmentIds: [record.id] }),
  });
  expect(patch.status).toBe(200);
  const client = new Client({ name: 'review-images-test', version: '1.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/service/stdio.ts'],
      cwd: process.cwd(), env: { PATH: process.env.PATH ?? '', DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken }, stderr: 'pipe' }));
    const result = await client.callTool({ name: 'design_list_artboard_approvals', arguments: { workingCopyId, status: 'needs_rework' } });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { artboards: [{ artboardId, attachments: [expect.objectContaining({ id: record.id })] }] } });
    const mcpResource = await client.readResource({ uri: record.resourceUri });
    expect(mcpResource.contents).toEqual([expect.objectContaining({ blob: image.base64, mimeType: 'image/png' })]);
  } finally { await client.close(); }
  const handoff = await operation('design_prepare_handoff', { workingCopyId, pageId: 'page-landing' });
  expect(handoff.attachments).toEqual([expect.objectContaining({ id: record.id })]);
});

test('comment and reply attachments persist with C02 coordinates through resize and compose into the screenshot', async () => {
  const image = await operation('design_upload_review_attachment', { workingCopyId, fileName: 'sketch.png', mimeType: 'image/png', base64: (await png()).toString('base64') });
  const rendered = await operation('design_render', { workingCopyId, artboardId });
  expect(rendered.status).toBe('ready');
  const rect = { x: 70, y: 70, width: 50, height: 40 };
  const geometry = {
    schemaVersion: 1 as const, coordSpace: 'artboard-px' as const, bounds: rect, pin: { x: 80, y: 80, artboardId },
    layers: [{ artboardId, viewport: rendered.viewport, strokes: [{ id: 'stroke-1', colorToken: 'blue' as const,
      points: [{ x: 80, y: 80 }, { x: 105, y: 90 }] }] }],
  };
  const created = await service.operations.execute('design_create_comment', {
    workingCopyId, target: { kind: 'region', projectId: rendered.projectId, artboardId, rect },
    observed: { contentRevision: rendered.contentRevision, renderId: rendered.renderId, theme: rendered.theme,
      viewport: rendered.viewport, scenario: rendered.scenario, scroll: { x: 0, y: 0 } },
    attachmentIds: [image.id], drawingGeometry: geometry,
  }, human);
  expect(created.ok, JSON.stringify(created)).toBe(true);
  if (!created.ok) return;
  const reply = await fetch(`${service.controlOrigin}/api/working-copies/${workingCopyId}/comments/${created.data.id}/replies`, {
    method: 'POST', headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedThreadVersion: 1, body: 'Measured on the old viewport', attachmentIds: [image.id] }),
  });
  expect(reply.status).toBe(200);
  const updated = await operation('design_set_artboard_appearance', { workingCopyId, artboardId, expectedRevision: revision, width: 840, height: 640 });
  const comments = await operation('design_list_comments', { workingCopyId, artboardId, waitForOriginals: false });
  const thread = comments.threads[0]?.thread;
  expect(thread?.messages).toHaveLength(2);
  expect(thread?.messages.map(message => message.attachments?.[0]?.id)).toEqual([image.id, image.id]);
  expect(thread?.drawingGeometry).toMatchObject(geometry);
  const plain = await operation('design_screenshot_artboard', { workingCopyId, artboardId, contentRevision: updated.contentRevision });
  const overlay = await operation('design_screenshot_artboard', { workingCopyId, artboardId, contentRevision: updated.contentRevision, includePencilOverlay: true, includeCommentPins: true });
  expect(overlay.viewport).toEqual({ width: 840, height: 640 });
  expect(overlay.sha256).not.toBe(plain.sha256);
  const brief = await operation('design_prepare_handoff', { workingCopyId, pageId: 'page-landing' });
  expect(brief.attachments).toEqual([expect.objectContaining({ id: image.id })]);
  expect(brief.threads[0]?.thread.drawingGeometry).toMatchObject(geometry);
});

test('a project clone preserves an approval note without carrying attachment IDs from its source', async () => {
  const image = await operation('design_upload_review_attachment', {
    workingCopyId, fileName: 'rework.png', mimeType: 'image/png', base64: (await png()).toString('base64'),
  });
  await operation('design_set_artboard_approval', {
    workingCopyId, artboardId, expectedRevision: revision, status: 'needs_rework', note: 'Increase the contrast', attachmentIds: [image.id],
  });
  const clone = await operation('design_clone_project', { sourceWorkingCopyId: workingCopyId, slug: 'approval-copy' });
  const topology = await operation('design_get_context', { workingCopyId: clone.workingCopyId, detail: 'topology' });
  const copiedBoard = topology.topology?.artboards.find(({ value }) => value.id === artboardId)?.value;
  expect(copiedBoard?.approval).toEqual(expect.objectContaining({ status: 'needs_rework', note: 'Increase the contrast' }));
  expect(copiedBoard?.approval).not.toHaveProperty('attachmentIds');
  const approvals = await operation('design_list_artboard_approvals', { workingCopyId: clone.workingCopyId, status: 'needs_rework' });
  const approval = approvals.artboards.find(board => board.artboardId === artboardId);
  expect(approval?.approval).toMatchObject({ status: 'needs_rework', note: 'Increase the contrast' });
  expect(approval?.approval?.attachmentIds).toBeUndefined();
  const source = await operation('design_list_artboard_approvals', { workingCopyId, status: 'needs_rework' });
  expect(source.artboards[0]?.attachments?.map(item => item.id)).toEqual([image.id]);
});

test('an approval with a missing attachment still returns its valid image and note', async () => {
  const put = (payload: Buffer) => operation('design_upload_review_attachment', {
    workingCopyId, fileName: 'rework.png', mimeType: 'image/png', base64: payload.toString('base64'),
  });
  const present = await put(await png());
  const missing = await put(await sharp({ create: { width: 4, height: 4, channels: 3, background: '#777777' } }).png().toBuffer());
  await operation('design_set_artboard_approval', {
    workingCopyId, artboardId, expectedRevision: revision, status: 'needs_rework', note: 'Two examples', attachmentIds: [present.id, missing.id],
  });
  await unlink(path.join(root, '.system/review/attachments', missing.sha256 + '.png'));
  const approvals = await operation('design_list_artboard_approvals', { workingCopyId, status: 'needs_rework' });
  expect(approvals.artboards[0]).toMatchObject({
    artboardId, comment: 'Two examples', attachments: [expect.objectContaining({ id: present.id })],
    approval: { attachmentIds: [present.id], attachments: [expect.objectContaining({ id: present.id })] },
  });
});
