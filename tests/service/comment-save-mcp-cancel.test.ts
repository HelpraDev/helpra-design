import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, test, vi } from 'vitest';
import type { RenderRecord } from '../../src/contracts/render.js';
import type { CreateThreadInput } from '../../src/contracts/review.js';
import { createLocalGuide } from '../../src/guide/bundle.js';
import { ReplayBrowser } from '../../src/render/replay.js';
import { createReviewService } from '../../src/review/service.js';
import { createMcpServer } from '../../src/service/mcp.js';
import { createOperations } from '../../src/service/operations.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { createDesignService } from '../../src/system/index.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { renderHarness } from '../render/harness.js';

const artboardId = 'artboard-landing-desktop';
const actor = { kind: 'agent', trustedLocal: true, channel: 'mcp' } as const;

function commentFor(render: RenderRecord, body: string): CreateThreadInput {
  const { projectId, workingCopyId, renderId, contentRevision, theme, viewport, scenario } = render;
  return { workingCopyId, submissionId: randomUUID(), body,
    target: { kind: 'node', projectId, artboardId, nodeId: 'hero-primary-control' },
    observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    changeScope: { kind: 'artboard', artboardId } };
}

function holdInspection() {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const cancelled: AbortSignal[] = [];
  const replay = vi.spyOn(ReplayBrowser.prototype, 'inspect').mockImplementation(async (record, _, signal) => {
    let abort = () => {};
    try {
      await Promise.race([gate, new Promise<void>((_, reject) => {
        if (!signal) return;
        abort = () => { cancelled.push(signal); reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      })]);
      return { renderId: record.renderId, contentRevision: record.contentRevision, nodes: [], warnings: [] };
    } finally { signal?.removeEventListener('abort', abort); }
  });
  return { release, cancelled, replay };
}

test('external MCP cancellation stops queued and active comment preflight before writing', async () => {
  const fx = await externalEditorFixture({ tls: true });
  const held = holdInspection();
  const admission = vi.spyOn(WorkBudget.prototype, 'run');
  const transport = new AbortController();
  const calls: Promise<unknown>[] = [];
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId } = fx.a;
    const rendered = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const mcp = await externalMcp(fx, 'designer');
    admission.mockClear();
    const send = (id: number, body: string) => {
      const task = fx.raw('/mcp', mcp.headers, 'POST', { jsonrpc: '2.0', id, method: 'tools/call',
        params: { name: 'design_create_comment', arguments: commentFor(rendered, body) } }, false, transport.signal);
      calls.push(task.catch(() => undefined));
      return task;
    };
    const active = send(10, 'Cancel active');
    const first = send(11, 'Keep one');
    const second = send(12, 'Keep two');
    await expect.poll(() => held.replay.mock.calls.length).toBe(3);
    const waiting = send(13, 'Cancel queued');
    const preflight = admission.mock.contexts[0];
    await expect.poll(() => admission.mock.contexts.filter(context => context === preflight).length).toBe(4);
    for (const requestId of [13, 10]) {
      const response = await fx.raw('/mcp', mcp.headers, 'POST', {
        jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'Test cancellation' },
      });
      expect(response.status).toBe(202);
    }
    await expect.poll(() => held.cancelled.length).toBe(1);
    for (const reply of await Promise.all([active, waiting])) {
      expect(JSON.parse(reply.body)).toMatchObject({ error: { message: 'Request cancelled' } });
    }
    held.release();
    for (const result of await Promise.all([first, second])) expect(result.status).toBe(200);
    const comments = await fx.success('design_list_comments', { workingCopyId }, headers);
    expect(comments.threads.map(({ thread }) => thread.messages[0]?.body).sort()).toEqual(['Keep one', 'Keep two']);
    expect(held.replay).toHaveBeenCalledTimes(3);
  } finally {
    transport.abort();
    held.release();
    await Promise.all(calls);
    held.replay.mockRestore();
    admission.mockRestore();
    await fx.close();
  }
}, 30_000);

test.each(['design_create_comment', 'design_inspect'] as const)('local MCP forwards cancellation for %s to replay', async name => {
  const harness = await renderHarness();
  const { workspace, renderer } = harness;
  const design = createDesignService(workspace);
  const review = createReviewService(workspace, { evidence: {
    getRender: renderer.getRender, inspectDom: renderer.inspectDom, getCapture: renderer.getCapture,
    readResource: renderer.readResource, getValidation: (id, validation) => design.getValidation(id, validation),
  } });
  const operations = createOperations({ workspace, renderer, design, review });
  const server = createMcpServer({ execute: (name, input, signal) => operations.execute(name, input, { ...actor, signal }),
    guide: createLocalGuide(), resource: renderer.readResource, listOperations: async () => operations.listOperations(actor) });
  const client = new Client({ name: 'comment-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const held = holdInspection();
  const controller = new AbortController();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { workingCopyId } = harness.project;
    const record = await renderer.render({ artboardId, workingCopyId });
    const args = name === 'design_create_comment' ? commentFor(record, 'Cancel local')
      : { workingCopyId, artboardId, renderId: record.renderId, view: 'comment' };
    const request = client.callTool({ name, arguments: args },
      undefined, { signal: controller.signal }).catch(error => error);
    await expect.poll(() => held.replay.mock.calls.length).toBe(1);
    controller.abort();
    await request;
    await expect.poll(() => held.cancelled.length).toBe(1);
    held.release();
    expect((await review.listComments({ workingCopyId })).threads).toEqual([]);
  } finally {
    controller.abort();
    held.release();
    held.replay.mockRestore();
    await client.close();
    await server.close();
    await harness.close();
  }
}, 30_000);
