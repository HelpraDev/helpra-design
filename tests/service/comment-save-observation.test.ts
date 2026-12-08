import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { CreateThreadInput } from '../../src/contracts/review.js';
import { createDemoProject } from '../../src/project/demo.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { ReplayBrowser } from '../../src/render/replay.js';
import { createService } from '../../src/service/index.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { errorCode } from '../fixtures/external-account.js';
import { externalMcp } from '../fixtures/external-mcp.js';

const human = { kind: 'human', trustedLocal: true } as const;
const artboardId = 'artboard-landing-desktop';
let directory: string;
let root: string;
let service: Awaited<ReturnType<typeof createService>>;
let input: CreateThreadInput;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'helpra-comment-observation-'));
  root = join(directory, 'project');
  await createDemoProject(root);
  await writeFile(join(root, 'src', 'unrelated.html'), '<p>unrelated document</p>');
  service = await createService({ stateDir: join(directory, 'state'), controlPort: 0, previewPort: 0 });
  const { workingCopyId } = await service.workspace.openProject({ rootPath: root });
  const rendered = await service.operations.execute('design_render', { workingCopyId, artboardId }, human);
  if (!rendered.ok || rendered.data.status !== 'ready') throw new Error('Fixture render is unavailable');
  const { projectId, renderId, contentRevision, theme, viewport, scenario } = rendered.data;
  input = { workingCopyId, target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
    observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } }, body: 'Check the selected source' };
});

afterAll(async () => {
  await service?.close();
  await rm(directory, { recursive: true, force: true });
});

function createLocalComment(draft: CreateThreadInput) {
  return fetch(service.controlOrigin + '/api/operations/design_create_comment', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${service.token}` },
    body: JSON.stringify(draft),
  });
}

const retiredSnapshot = { ok: false, error: { code: 'submission_not_saved', details: { reason: 'snapshot_unavailable' } } };

test('inspects the observed local revision while its checkpoint is pending', async () => {
  const saved = join(root, historyPrefix(input.observed.contentRevision));
  const pending = join(directory, 'pending-checkpoint');
  const changed = join(root, 'src', 'later-revision.html');
  const inspect = () => service.operations.execute('design_inspect', { workingCopyId: input.workingCopyId,
    artboardId, renderId: input.observed.renderId, nodeId: 'hero-primary-control', view: 'comment' }, human);
  await rename(saved, pending);
  try {
    expect(await inspect()).toMatchObject({ ok: true, data: { contentRevision: input.observed.contentRevision } });
    await writeFile(changed, '<p>Next revision</p>');
    expect(await inspect()).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  } finally {
    await rm(changed, { force: true });
    await rename(pending, saved);
  }
});

test.each(['src/landing.html', 'src/layout.css', 'design-system/system.json', 'design-system/tokens/foundation.tokens.json'])('rejects a ready browser submission when saved %s is damaged', async member => {
  const filename = join(root, historyPrefix(input.observed.contentRevision), 'files', member);
  const before = await readFile(filename);
  const attempt = { ...input, submissionId: randomUUID() };
  await writeFile(filename, 'damaged saved file');
  try {
    const legacy = await createLocalComment(input);
    expect(legacy.status).toBe(503);
    expect(await legacy.json()).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
    await expect(service.workspace.getSnapshot(input.workingCopyId, input.observed.contentRevision))
      .rejects.toMatchObject({ code: 'snapshot_unavailable' });
    for (let retry = 0; retry < 2; retry++) {
      const result = await createLocalComment(attempt);
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject(retiredSnapshot);
    }
  } finally {
    await writeFile(filename, before);
  }
  const replay = await createLocalComment(attempt);
  expect(replay.status).toBe(409);
  expect(await replay.json()).toMatchObject(retiredSnapshot);
  expect(await service.operations.execute('design_list_comments', { workingCopyId: input.workingCopyId }, human))
    .toMatchObject({ ok: true, data: { threads: [] } });
});

test('local HTTP retires a submission whose observed render disappeared', async () => {
  const request = { ...input, submissionId: randomUUID(), observed: { ...input.observed, renderId: 'render-' + randomUUID() } };
  const legacy = await createLocalComment({ ...request, submissionId: undefined });
  expect(legacy.status).toBe(404);
  expect(await legacy.json()).toMatchObject({ ok: false, error: { code: 'render_not_found' } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await createLocalComment(request);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'submission_not_saved' } });
  }
  const edited = { ...input, submissionId: request.submissionId, body: 'Edited with fresh evidence' };
  expect(await (await createLocalComment(edited)).json()).toMatchObject({ ok: false, error: { code: 'operation_conflict' } });
  expect((await service.operations.execute('design_list_comments', { workingCopyId: input.workingCopyId }, human)))
    .toMatchObject({ ok: true, data: { threads: [] } });
  expect(await (await createLocalComment({ ...edited, submissionId: randomUUID() })).json()).toMatchObject({
    ok: true, data: { messages: [{ body: edited.body }] },
  });
});

test('checks the selected closure without auditing unrelated files while retaining full audit', async () => {
  const filename = join(root, historyPrefix(input.observed.contentRevision), 'files', 'src/unrelated.html');
  const before = await readFile(filename);
  await writeFile(filename, 'damaged unrelated file');
  try {
    expect(await service.operations.execute('design_create_comment', { ...input, submissionId: randomUUID() }, human))
      .toMatchObject({ ok: true, data: { threadVersion: 1 } });
    await expect(service.workspace.getSnapshot(input.workingCopyId, input.observed.contentRevision))
      .rejects.toMatchObject({ code: 'snapshot_unavailable' });
    expect(await service.operations.execute('design_create_comment', input, human))
      .toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  } finally {
    await writeFile(filename, before);
  }
});

test('external TLS retires a keyed submission with damaged saved inputs after authorization', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId, rootPath } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const draft: CreateThreadInput = {
      workingCopyId, submissionId: randomUUID(), body: 'Review an unavailable snapshot',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const filename = join(rootPath, historyPrefix(contentRevision), 'files', 'src', 'landing.html');
    const pristine = await readFile(filename);
    await writeFile(filename, '<p>Damaged immutable member</p>');
    try {
      const legacy = await fx.op('design_create_comment', { ...draft, submissionId: undefined }, headers);
      expect(legacy.status).toBe(503);
      expect(errorCode(legacy)).toBe('snapshot_unavailable');
      const rejected = await fx.op('design_create_comment', draft, headers);
      expect(rejected.status).toBe(409);
      expect(JSON.parse(rejected.body)).toMatchObject(retiredSnapshot);
      const journal = await readFile(join(rootPath, '.system/review/comment-submissions/rejections.json'), 'utf8');
      expect(JSON.parse(journal)).toMatchObject({ entries: [{ code: 'submission_not_saved', reason: 'snapshot_unavailable' }] });
    } finally {
      await writeFile(filename, pristine);
    }
    const replay = await fx.op('design_create_comment', draft, headers);
    expect(replay.status).toBe(409);
    expect(JSON.parse(replay.body)).toMatchObject(retiredSnapshot);
    expect((await fx.success('design_list_comments', { workingCopyId }, headers)).threads).toEqual([]);
  } finally { await fx.close(); }
}, 30_000);

test('external MCP retires an agent submission when snapshot verification fails during commit', async () => {
  const fx = await externalEditorFixture({ tls: true });
  try {
    const { headers } = await fx.session('designer');
    const mcp = await externalMcp(fx, 'designer');
    const { workingCopyId, projectId, rootPath } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const draft: CreateThreadInput = {
      workingCopyId, submissionId: randomUUID(), body: 'Review from an MCP agent',
      target: { projectId, artboardId, kind: 'region', rect: { x: 8, y: 8, width: 20, height: 20 } },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    };
    const filename = join(rootPath, historyPrefix(contentRevision), 'files', 'src', 'landing.html');
    const pristine = await readFile(filename);
    await writeFile(filename, '<p>Damaged immutable member</p>');
    try {
      expect(await mcp.call('design_create_comment', draft)).toMatchObject(retiredSnapshot);
      const journal = await readFile(join(rootPath, '.system/review/comment-submissions/rejections.json'), 'utf8');
      expect(JSON.parse(journal)).toMatchObject({ entries: [{ code: 'submission_not_saved', reason: 'snapshot_unavailable' }] });
    } finally {
      await writeFile(filename, pristine);
    }
    expect(await mcp.call('design_create_comment', draft)).toMatchObject(retiredSnapshot);
    expect(await mcp.call('design_list_comments', { workingCopyId })).toMatchObject({ ok: true, data: { threads: [] } });
    expect(await mcp.call('design_create_comment', { ...draft, submissionId: randomUUID() })).toMatchObject({
      ok: true, data: { messages: [{ author: 'agent', body: draft.body }] },
    });
  } finally { await fx.close(); }
}, 30_000);

test('external cold geometry replay does not occupy the write fence', async () => {
  let started = () => {};
  let release = () => {};
  const entered = new Promise<void>(resolve => { started = resolve; });
  const pause = new Promise<void>(resolve => { release = resolve; });
  const fx = await externalEditorFixture({ tls: true, beforeReplayLaunch: async () => { started(); await pause; } });
  let cold: Promise<unknown> | undefined;
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId } = fx.a;
    const render = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const { renderId, contentRevision, theme, viewport, scenario } = render;
    const observed = { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } };
    cold = fx.op('design_create_comment', {
      workingCopyId, observed, target: { kind: 'node', projectId, artboardId, nodeId: 'hero-primary-control' },
      submissionId: randomUUID(), body: 'Cold external node comment',
    }, headers);
    await entered;
    const region = fx.success('design_create_comment', {
      workingCopyId, observed, target: { kind: 'region', projectId, artboardId, rect: { x: 8, y: 8, width: 20, height: 20 } },
      submissionId: randomUUID(), body: 'Region uses its viewport bounds',
    }, headers);
    const deadline = AbortSignal.timeout(2_500);
    const elapsed = new Promise<void>(resolve => deadline.addEventListener('abort', () => resolve(), { once: true }));
    const saved = await Promise.race([region, elapsed]);
    expect(saved).toMatchObject({ messages: [{ body: 'Region uses its viewport bounds' }] });
    release();
    expect(await cold).toMatchObject({ status: 200 });
  } finally {
    release();
    try { await cold; } finally { await fx.close(); }
  }
}, 30_000);

test('verifies the saved bytes and render identity of a second drawing layer from another revision', async () => {
  const mobile = 'artboard-landing-mobile';
  const file = join(root, 'src', 'landing.html');
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replace('</head>', '<style>body { opacity: .97 }</style></head>'));
  try {
    const rendered = await service.operations.execute('design_render', { workingCopyId: input.workingCopyId, artboardId: mobile }, human);
    if (!rendered.ok || rendered.data.status !== 'ready') throw new Error('Mobile render is unavailable');
    const second = rendered.data;
    expect(second.contentRevision).not.toBe(input.observed.contentRevision);
    const firstId = input.observed.renderId;
    const bounds = input.target.rect;
    if (!firstId || !bounds) throw new Error('Primary render is unavailable');
    const drawing: CreateThreadInput = {
      ...input, body: 'Two rendered drawing layers', submissionId: randomUUID(),
      drawingGeometry: { schemaVersion: 1, coordSpace: 'artboard-px', bounds, pin: { artboardId, x: 10, y: 10 },
        layers: [
          { artboardId, viewport: input.observed.viewport },
          { artboardId: mobile, viewport: second.viewport },
        ].map(layer => ({ ...layer, strokes: [{ id: randomUUID(), colorToken: 'copper', strokeWidth: 2,
          points: [{ x: 10, y: 10 }, { x: 20, y: 20 }] }] })),
      }, drawingLayerRenders: [{ artboardId, renderId: firstId }, { artboardId: mobile, renderId: second.renderId }],
    };
    const create = (request: CreateThreadInput) => service.operations.execute('design_create_comment', request, human);
    const advertised = service.operations.listOperations(human).find(operation => operation.name === 'design_create_comment')?.inputSchema;
    expect(advertised).toMatchObject({ if: { properties: { observed: { required: ['renderId'] },
      drawingGeometry: { properties: { layers: { minItems: 2 } } } } }, then: { required: ['drawingLayerRenders'] } });
    const legacy = { ...drawing, submissionId: undefined };
    expect(await create({ ...legacy, drawingLayerRenders: undefined })).toMatchObject({ ok: false, error: { code: 'drawing_recapture_required' } });
    const missingLayers = { ...drawing, submissionId: randomUUID(), drawingLayerRenders: undefined };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await create(missingLayers)).toMatchObject({ ok: false, error: { code: 'drawing_recapture_required' } });
    }
    expect(await create({ ...legacy, drawingLayerRenders: [{ artboardId, renderId: firstId }, { artboardId: mobile, renderId: firstId }] }))
      .toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const stale = { ...legacy, drawingLayerRenders: [{ artboardId, renderId: firstId }, { artboardId: mobile, renderId: null }] };
    expect(await create(stale))
      .toMatchObject({ ok: false, error: { code: 'validation_stale' } });
    expect(await create({ ...stale, submissionId: randomUUID() }))
      .toMatchObject({ ok: false, error: { code: 'submission_not_saved' } });
    expect(await create(drawing)).toMatchObject({ ok: true, data: { threadVersion: 1, extensions: { drawingLayerObservations: [
      { artboardId, renderId: firstId, contentRevision: input.observed.contentRevision },
      { artboardId: mobile, renderId: second.renderId, contentRevision: second.contentRevision },
    ] } } });
    const savedMobileHtml = join(root, historyPrefix(second.contentRevision), 'files', 'src', 'landing.html');
    const intact = await readFile(savedMobileHtml);
    const damaged = { ...drawing, submissionId: randomUUID() };
    await writeFile(savedMobileHtml, 'Damaged second-layer snapshot');
    try {
      expect(await create(legacy)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
      expect(await create(damaged)).toMatchObject(retiredSnapshot);
    } finally { await writeFile(savedMobileHtml, intact); }
    expect(await create(damaged)).toMatchObject(retiredSnapshot);
    const listed = await service.operations.execute('design_list_comments', { workingCopyId: input.workingCopyId }, human);
    if (!listed.ok) throw new Error('Comment list unavailable');
    expect(listed.data.threads.filter(({ thread }) => thread.messages[0]?.body === drawing.body)).toHaveLength(1);
  } finally { await writeFile(file, original); }
}, 30_000);

test('external create and geometry preparation share a bounded queue and stop on disconnect', async () => {
  const fx = await externalEditorFixture({ tls: true });
  const clients = new AbortController();
  const queued = new AbortController();
  let cancelled = 0;
  const requests: Promise<unknown>[] = [];
  const replay = vi.spyOn(ReplayBrowser.prototype, 'inspect').mockImplementation(async (_render, _scroll, signal) => {
    if (!signal) throw new Error('External replay has no cancellation signal');
    await new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => { cancelled++; reject(signal.reason); }, { once: true });
    });
    throw new Error('Replay must stop with its request');
  });
  try {
    const { headers } = await fx.session('designer');
    const { workingCopyId, projectId } = fx.a;
    const { renderId, contentRevision, theme, viewport, scenario } = await fx.success('design_render', { workingCopyId, artboardId }, headers);
    const geometry = { workingCopyId, renderId, artboardId, view: 'comment' };
    const cold = { workingCopyId, target: { kind: 'node', projectId, artboardId, nodeId: 'hero-primary-control' },
      observed: { renderId, contentRevision, theme, viewport, scenario, scroll: { x: 0, y: 0 } }, body: 'Cancelled cold comment' };
    requests.push(
      fx.op('design_inspect', geometry, headers, clients.signal).catch(() => undefined),
      fx.op('design_create_comment', { ...cold, submissionId: randomUUID() }, headers, clients.signal).catch(() => undefined),
      fx.op('design_inspect', geometry, headers, clients.signal).catch(() => undefined),
    );
    await expect.poll(() => replay.mock.calls.length).toBe(3);
    const overflow = Promise.any(Array.from({ length: 9 }, (_, index) => {
      const task = index % 2 ? fx.op('design_inspect', geometry, headers, queued.signal)
        : fx.op('design_create_comment', { ...cold, submissionId: randomUUID() }, headers, queued.signal);
      requests.push(task.catch(() => undefined));
      return task.then(response => {
        if (response.status === 429) return response;
        throw new Error('Expected a full preflight queue');
      });
    }));
    expect(errorCode(await overflow)).toBe('resource_limit');
    expect(replay).toHaveBeenCalledTimes(3);
    queued.abort();
    await Promise.all(requests.slice(3));
    clients.abort();
    await expect.poll(() => cancelled).toBe(3);
    const saved = await fx.success('design_create_comment', { ...cold, submissionId: randomUUID(), body: 'After disconnect',
      target: { kind: 'region', projectId, artboardId, rect: { x: 8, y: 8, width: 20, height: 20 } } }, headers);
    expect(saved.messages[0]?.body).toBe('After disconnect');
    expect(replay).toHaveBeenCalledTimes(3);
    expect((await fx.success('design_list_comments', { workingCopyId }, headers)).threads.map(({ thread }) => thread.id)).toEqual([saved.id]);
  } finally {
    clients.abort();
    queued.abort();
    await Promise.all(requests);
    replay.mockRestore();
    await fx.close();
  }
}, 30_000);
