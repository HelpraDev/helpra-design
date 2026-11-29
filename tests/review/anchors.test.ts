import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setup, node, render, nextRevision, type Fixture } from './fixture.js';

describe('stable logical anchors', () => {
  let f: Fixture;
  beforeEach(async () => { f = await setup(); });
  afterEach(async () => { await rm(f.root, { recursive: true, force: true }); });
  const resolve = (f: Fixture) => f.service.resolveAnchor({ workingCopyId: 'wc_one', anchor: f.input.target, renderId: 'render_before' });

  it('follows a stable ID when layout moves', async () => {
    f.setNodes([node('button_one', undefined, 300)]);
    const result = await resolve(f);
    expect(result.status).toBe('exact');
    expect(result.rect?.x).toBe(300);
  });

  it('keeps the observed click on an unmoved node and projects it onto the resized same-ID node', async () => {
    const thread = await f.service.createThread({
      ...f.input,
      observed: { ...f.input.observed, scroll: { x: 0, y: 0 } },
      target: { ...f.input.target, hints: { relativePoint: { x: 35.125, y: 35.5 } } },
    }, 'human');
    expect((await f.service.resolveThreadAnchor('wc_one', thread, 'render_before')).anchor.hints?.relativePoint)
      .toEqual({ x: 35.125, y: 35.5 });
    const moved = render('render_moved', nextRevision);
    f.renders.set(moved.renderId, moved);
    f.setRevision(nextRevision);
    const newRect = { x: 300, y: 120, width: 200, height: 40 };
    f.setNodes([{ ...node('button_one'), rect: newRect }]);
    const { threads } = await f.service.listComments({ workingCopyId: 'wc_one' });
    expect(threads[0]?.anchorStatus).toMatchObject({
      status: 'exact', rect: newRect,
      anchor: { nodeId: 'button_one', rect: newRect, hints: { relativePoint: { x: 350.25, y: 135.5 } } },
    });
    expect(threads[0]?.thread.target.hints?.relativePoint).toEqual({ x: 35.125, y: 35.5 });

    const destination = { ...f.input.target, nodeId: 'renamed_button' };
    await writeFile(join(f.root, '.system/review/anchor-map.json'), JSON.stringify({
      schemaVersion: 1,
      mappings: [{ from: f.input.target, to: destination, author: 'human', reason: 'Renamed the authored node' }],
    }));
    const mappedRect = { x: 380, y: 180, width: 200, height: 80 };
    f.setNodes([{ ...node('renamed_button'), rect: mappedRect }]);
    expect(await f.service.resolveThreadAnchor('wc_one', thread, moved.renderId)).toMatchObject({
      status: 'exact', rect: mappedRect,
      anchor: { nodeId: 'renamed_button', rect: mappedRect, hints: { relativePoint: { x: 430.25, y: 211 } } },
    });
  });

  it('retains stable entity context when repeated rows reorder', async () => {
    f.input.target.instanceId = 'customer_42';
    f.setNodes([node('button_one', 'customer_77', 20), node('button_one', 'customer_42', 500)]);
    expect((await resolve(f)).rect?.x).toBe(500);
    f.setNodes([node('button_one', 'customer_42', 20), node('button_one', 'customer_77', 500)]);
    expect((await resolve(f)).rect?.x).toBe(20);
  });

  it('persists the unique observed instance and never retargets a different visible entity', async () => {
    f.setNodes([node('button_one', 'customer_42', 20)]);
    const thread = await f.service.createThread(f.input, 'human');
    expect(thread.target.instanceId).toBe('customer_42');
    f.setNodes([node('button_one', 'customer_77', 500)]);
    const result = await f.service.resolveAnchor({ workingCopyId: 'wc_one', anchor: thread.target, renderId: 'render_before' });
    expect(result.status).toBe('missing');
    expect((await resolve(f)).status).toBe('ambiguous');
  });

  it('returns ambiguous for duplicate IDs and incomplete repeated context', async () => {
    f.setNodes([node('button_one', 'customer_42'), node('button_one', 'customer_77')]);
    expect((await resolve(f)).status).toBe('ambiguous');
    f.input.target.instanceId = 'customer_42';
    f.setNodes([node('button_one', 'customer_42'), node('button_one', 'customer_42')]);
    expect((await resolve(f)).status).toBe('ambiguous');
  });

  it('preserves missing threads and never silently confirms a similar node', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.setNodes([node('different_button')]);
    expect((await resolve(f)).status).toBe('missing');
    f.input.target.hints = { text: 'Continue' };
    const candidate = await resolve(f);
    expect(candidate.status).toBe('candidate');
    expect(candidate.anchor.nodeId).toBe('button_one');
    expect(candidate.candidates?.[0]?.nodeId).toBe('different_button');
    expect((await f.service.getThread('wc_one', thread.id)).status).toBe('open');
  });

  it('uses an authored explicit refactor map only after exact lookup', async () => {
    await f.service.createThread(f.input, 'human');
    const to = { ...f.input.target, nodeId: 'renamed_button' };
    await writeFile(join(f.root, '.system/review/anchor-map.json'), JSON.stringify({ schemaVersion: 1, mappings: [{ from: f.input.target, to, author: 'human', reason: 'Rename stable node after component extraction' }] }));
    f.setNodes([node('button_one', undefined, 10), node('renamed_button', undefined, 400)]);
    expect((await resolve(f)).rect?.x).toBe(10);
    f.setNodes([node('renamed_button', undefined, 400)]);
    const result = await resolve(f);
    expect(result.status).toBe('exact');
    expect(result.anchor.nodeId).toBe('renamed_button');
    expect(result.rect?.x).toBe(400);
  });

  it('reports ambiguous conflicting mappings and missing mapped destinations', async () => {
    await f.service.createThread(f.input, 'human');
    f.setNodes([]);
    const mapping = { from: f.input.target, to: { ...f.input.target, nodeId: 'renamed_button' }, author: 'human', reason: 'Refactor' };
    const path = join(f.root, '.system/review/anchor-map.json');
    await writeFile(path, JSON.stringify({ schemaVersion: 1, mappings: [mapping, { ...mapping, to: { ...mapping.to, nodeId: 'other' } }] }));
    expect((await resolve(f)).status).toBe('ambiguous');
    await writeFile(path, JSON.stringify({ schemaVersion: 1, mappings: [mapping] }));
    expect((await resolve(f)).status).toBe('missing');
  });

  it('does not offer text candidates from a different artboard without an explicit map', async () => {
    f.renders.get('render_before')!.artboardId = 'board_other';
    f.input.target.hints = { text: 'Continue' };
    f.setNodes([node('similar_button')]);
    expect((await resolve(f)).status).toBe('missing');
  });

  it('supports logical regional anchors for content without a DOM target', async () => {
    f.input.target = { projectId: 'project_one', artboardId: 'board_one', kind: 'region', rect: { x: 40, y: 80, width: 120, height: 90 } };
    expect((await resolve(f)).status).toBe('exact');
    f.input.target.rect = { x: 780, y: 80, width: 120, height: 90 };
    expect((await resolve(f)).status).toBe('missing');
  });

  it('lists current anchor statuses without mutating persisted thread state', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.setRevision(nextRevision);
    f.renders.set('render_after', render('render_after', nextRevision));
    f.setNodes([]);
    const result = await f.service.listComments({ workingCopyId: 'wc_one' });
    expect(result.threads[0]?.anchorStatus.status).toBe('missing');
    expect(result.threads[0]?.anchorStatus.renderId).toBe('render_after');
    expect(await f.service.getThread('wc_one', thread.id)).toEqual(thread);
  });
});
