import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rm } from 'node:fs/promises';
import { ValidationStore } from '../../src/system/report-store.js';
import { setup, addressedInput, capture, nextRevision, node, render, report, type Fixture } from './fixture.js';

describe('honest addressed evidence', () => {
  let f: Fixture;
  beforeEach(async () => { f = await setup(); });
  afterEach(async () => { await rm(f.root, { recursive: true, force: true }); });

  it('accepts saved applicable validation and exact current capture receipts', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const addressed = await f.service.markAddressed(addressedInput(thread.id), 'agent');
    expect(addressed.status).toBe('addressed');
    expect(addressed.addressed).toMatchObject({ threadVersion: 1, validationId: 'validation_one', complete: true });
    await expect(f.service.markAddressed(addressedInput(thread.id, 2), 'human')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('rejects arbitrary report IDs and forged passed flags with missing or failed checks', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    await expect(f.service.markAddressed({ ...addressedInput(thread.id), validationId: 'invented_validation' }, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.reports.set('validation_one', { ...report(), checks: [], passed: true });
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    const failed = report();
    failed.checks[0]!.status = 'failed';
    f.reports.set('validation_one', failed);
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    const incomplete = report();
    incomplete.checks[0]!.status = 'incomplete';
    f.reports.set('validation_one', incomplete);
    await expect(f.service.markAddressed({ ...addressedInput(thread.id), limitations: ['Some checks unavailable'] }, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
  });

  it('rejects another working copy, scope, stale revision and unvalidated capture IDs', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    for (const changed of [
      { ...report(), workingCopyId: 'wc_other' },
      { ...report(), contentRevision: nextRevision },
    ]) {
      f.reports.set('validation_one', changed);
      await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_stale' });
    }
    f.reports.set('validation_one', { ...report(), scope: { kind: 'component', componentId: 'unrelated_component' } });
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.reports.set('validation_one', report());
    await expect(f.service.markAddressed({ ...addressedInput(thread.id), captureIds: ['invented_capture'] }, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.setRevision(nextRevision);
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_stale' });
  });

  it('rejects captures from a different revision even if listed in validation', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const newer = render('render_after', nextRevision);
    f.renders.set(newer.renderId, newer);
    f.captures.set('capture_one', capture(newer));
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_stale' });
  });

  it('rejects unrelated crops and capture metadata that disagrees with the render', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const valid = f.captures.get('capture_one')!;
    f.captures.set('capture_one', { ...valid, rect: { x: 500, y: 400, width: 40, height: 40 } });
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.captures.set('capture_one', { ...valid, theme: 'dark' });
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_stale' });
    f.captures.set('capture_one', { ...valid, rect: { x: 0, y: 0, width: 200, height: 100 } });
    expect((await f.service.markAddressed(addressedInput(thread.id), 'agent')).addressed?.complete).toBe(true);
  });

  it('requires rendered evidence to include the scrolled region even when a capture has no explicit crop', async () => {
    const rect = { x: 20, y: 750, width: 10, height: 25 };
    const thread = await f.service.createThread({
      ...f.input,
      observed: { ...f.input.observed, scroll: { x: 0, y: 500 } },
      target: {
        projectId: f.input.target.projectId, artboardId: f.input.target.artboardId, kind: 'region', rect,
        hints: { relativePoint: { x: 25, y: 760 } },
      },
    }, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const viewportOnly = f.captures.get('capture_one')!;
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.captures.set('capture_one', { ...viewportOnly, rect: { ...rect, y: 740, height: 25 } });
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.captures.set('capture_one', { ...viewportOnly, width: 1600, height: 1800, scale: 2 });
    expect((await f.service.markAddressed(addressedInput(thread.id), 'agent')).addressed?.complete).toBe(true);
  });

  it('accepts a passed current scene showing the requested node removed and rejects unrelated crops', async () => {
    const thread = await f.service.createThread({ ...f.input, body: 'Remove the redundant Continue button' }, 'human');
    const current = render('render_after', nextRevision);
    f.renders.set(current.renderId, current);
    const original = f.evidence.inspectDom;
    f.evidence.inspectDom = async (query) => {
      const observation = await original(query);
      return query.renderId === current.renderId ? { ...observation, nodes: [] } : observation;
    };
    f.setRevision(nextRevision);
    f.reports.set('validation_one', { ...report(nextRevision), createdAt: new Date(Date.parse(thread.createdAt) + 1).toISOString() });
    const input = { ...addressedInput(thread.id), contentRevision: nextRevision, summary: 'Removed the Continue button' };
    const currentCapture = capture(current);
    f.captures.set(currentCapture.id, { ...currentCapture, rect: { x: 400, y: 300, width: 40, height: 30 } });
    await expect(f.service.markAddressed(input, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.captures.set(currentCapture.id, currentCapture);
    const inspect = f.evidence.inspectDom;
    f.evidence.inspectDom = async (query) => {
      const observation = await inspect(query);
      return query.renderId === current.renderId ? { ...observation, nodes: [node('button_one', 'unconfirmed_instance')] } : observation;
    };
    await expect(f.service.markAddressed(input, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.evidence.inspectDom = inspect;
    const addressed = await f.service.markAddressed(input, 'agent');
    expect(addressed).toMatchObject({ status: 'addressed', addressed: { complete: true } });
  });

  it('requires fresh validation after a new message even when source and CAS version are current', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    const old = f.reports.get('validation_one')!;
    old.createdAt = thread.createdAt;
    const reply = await f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'New typography requirement', requirements: [{ property: 'fontSize', value: 48 }] }, 'human');
    await expect(f.service.markAddressed(addressedInput(thread.id, reply.threadVersion), 'agent')).rejects.toMatchObject({ code: 'validation_stale' });
    f.reports.set('validation_fresh', { ...old, id: 'validation_fresh', createdAt: new Date(Date.parse(reply.updatedAt) + 1).toISOString() });
    const result = await f.service.markAddressed({ ...addressedInput(thread.id, reply.threadVersion), validationId: 'validation_fresh' }, 'agent');
    expect(result.status).toBe('addressed');
  });

  it('accepts representative real visuals with coverage counts while requiring all known source consumers', async () => {
    const thread = await f.service.createThread({ ...f.input, changeScope: { kind: 'component', componentId: 'shared_button' } }, 'human');
    const shared = { ...report(), createdAt: new Date(Date.parse(thread.createdAt) + 1).toISOString(), scope: { kind: 'component' as const, componentId: 'shared_button' }, usageCoverage: { found: ['landing', 'admin'], updated: ['landing', 'admin'], visualChecked: ['landing'], unknown: [] } };
    f.reports.set('validation_one', shared);
    const result = await f.service.markAddressed(addressedInput(thread.id), 'agent');
    expect(result.addressed?.limitations).toEqual(['Representative captures visually checked 1 of 2 known usages; source checks covered all known usages.']);
    const reopened = await f.service.setThreadStatus({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: result.threadVersion, status: 'open' }, 'human');
    shared.usageCoverage.updated = ['landing'];
    await expect(f.service.markAddressed(addressedInput(thread.id, reopened.threadVersion), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
  });

  it('keeps missing representative canvases incomplete and cannot use that gap to bypass the target crop', async () => {
    const thread = await f.service.createThread({ ...f.input, changeScope: { kind: 'component', componentId: 'shared_button' } }, 'human');
    const shared = { ...report(), createdAt: new Date(Date.parse(thread.createdAt) + 1).toISOString(), scope: { kind: 'component' as const, componentId: 'shared_button' }, visualCoverage: { requiredCanvasIds: ['landing', 'admin'], capturedCanvasIds: ['landing'], missingCanvasIds: ['admin'] } };
    f.reports.set('validation_one', shared);
    await expect(f.service.markAddressed({ ...addressedInput(thread.id), limitations: ['Admin canvas still requires representative capture'] }, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    const visual = shared.checks.find((check) => check.name === 'visual')!;
    visual.status = 'incomplete';
    visual.diagnostics = [{ code: 'visual_canvas_incomplete', message: 'Admin canvas has not been captured', severity: 'warning' }];
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    const original = f.captures.get('capture_one')!;
    f.captures.set('capture_one', { ...original, rect: { x: 500, y: 400, width: 40, height: 40 } });
    await expect(f.service.markAddressed({ ...addressedInput(thread.id), limitations: ['Admin canvas still requires representative capture'] }, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    f.captures.set('capture_one', original);
    const result = await f.service.markAddressed({ ...addressedInput(thread.id), limitations: ['Admin canvas still requires representative capture'] }, 'agent');
    expect(result.addressed?.complete).toBe(false);
  });

  it('rejects legacy shared evidence without canvas coverage and omitted proof captures', async () => {
    const thread = await f.service.createThread({ ...f.input, changeScope: { kind: 'component', componentId: 'shared_button' } }, 'human');
    const shared = { ...report(), createdAt: new Date(Date.parse(thread.createdAt) + 1).toISOString(), scope: { kind: 'component' as const, componentId: 'shared_button' } };
    delete shared.visualCoverage;
    f.reports.set('validation_one', shared);
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    shared.visualCoverage = { requiredCanvasIds: ['canvas_one'], capturedCanvasIds: ['canvas_one'], missingCanvasIds: [] };
    shared.captureIds.push('capture_two');
    f.captures.set('capture_two', { ...f.captures.get('capture_one')!, id: 'capture_two' });
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    const complete = await f.service.markAddressed({ ...addressedInput(thread.id), captureIds: shared.captureIds }, 'agent');
    expect(complete.addressed?.captureIds).toEqual(['capture_one', 'capture_two']);
  });

  it('allows honest unavailable visual evidence only as an incomplete addressed receipt', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const unavailable = report();
    unavailable.passed = true;
    unavailable.captureIds = [];
    unavailable.checks.find((check) => check.name === 'visual')!.status = 'incomplete';
    unavailable.checks.find((check) => check.name === 'visual')!.diagnostics = [{ code: 'capture_unavailable', message: 'Browser capture is unavailable', severity: 'warning' }];
    f.reports.set('validation_one', unavailable);
    await expect(f.service.markAddressed({ ...addressedInput(thread.id), captureIds: [] }, 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    const addressed = await f.service.markAddressed({ ...addressedInput(thread.id), captureIds: [], limitations: ['Capture unavailable; visual result still needs human review'] }, 'agent');
    expect(addressed.addressed?.complete).toBe(false);
  });

  it('composes with the real persisted validation store for explicitly incomplete evidence', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    const persisted = report();
    persisted.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    persisted.captureIds = [];
    const visual = persisted.checks.find((check) => check.name === 'visual')!;
    visual.status = 'incomplete';
    visual.diagnostics = [{ code: 'capture_unavailable', message: 'Managed browser unavailable', severity: 'warning' }];
    const store = new ValidationStore(f.workspace);
    await store.put(persisted);
    f.evidence.getValidation = (workingCopyId, id) => store.get(workingCopyId, id);
    const result = await f.service.markAddressed({ ...addressedInput(thread.id), captureIds: [], limitations: ['Managed browser unavailable; human visual verification still required'] }, 'agent');
    expect(result.addressed?.complete).toBe(false);
    expect(result.addressed?.validationId).toBe(persisted.id);
  });

  it('serializes validation commits with the review checkpoint lease and rejects stale updates', async () => {
    const store = new ValidationStore(f.workspace), initial = report();
    await expect(store.put(initial)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(store.get(initial.workingCopyId, initial.id)).rejects.toMatchObject({ code: 'missing_reference' });
    await f.workspace.ensureSnapshot(initial.workingCopyId, initial.contentRevision);
    await store.put(initial);
    const release = await f.service.acquireMutationLease('wc_one');
    let finished = false;
    const updated = { ...initial, createdAt: new Date(Date.parse(initial.createdAt) + 1000).toISOString() };
    const pending = store.put(updated, initial).then(() => { finished = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(finished).toBe(false);
      expect(await store.get('wc_one', initial.id)).toEqual(initial);
    } finally { await release(); }
    await pending;
    expect(await store.get('wc_one', initial.id)).toEqual(updated);
    await expect(store.put(initial, initial)).rejects.toMatchObject({ code: 'validation_stale' });
    expect(await store.get('wc_one', initial.id)).toEqual(updated);
  });

  it('preserves incomplete dynamic usage coverage explicitly', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    const dynamic = report();
    dynamic.usageCoverage.unknown = ['dynamic_consumer'];
    f.reports.set('validation_one', dynamic);
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_incomplete' });
    const result = await f.service.markAddressed({ ...addressedInput(thread.id), limitations: ['Dynamic consumer could not be located statically'] }, 'agent');
    expect(result.addressed?.complete).toBe(false);
  });

  it('cannot let old work close a new message during evidence lookup', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    let release: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const validating = new Promise<void>((resolve) => { entered = resolve; });
    f.onValidation(async () => { entered?.(); await waiting; });
    const addressed = f.service.markAddressed(addressedInput(thread.id), 'agent');
    await validating;
    const reply = f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1, body: 'New requirement arrives' }, 'human');
    release?.();
    await addressed;
    await expect(reply).rejects.toMatchObject({ code: 'thread_conflict' });
    const reloaded = await f.service.getThread('wc_one', thread.id);
    const freshReply = await f.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: reloaded.threadVersion, body: 'New requirement arrives' }, 'human');
    expect(freshReply.status).toBe('open');
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'thread_conflict' });
  });

  it('detects a source change during evidence verification before persisting addressed', async () => {
    const thread = await f.service.createThread(f.input, 'human');
    f.reports.get('validation_one')!.createdAt = new Date(Date.parse(thread.createdAt) + 1).toISOString();
    f.onValidation(async () => { f.setRevision(nextRevision); });
    await expect(f.service.markAddressed(addressedInput(thread.id), 'agent')).rejects.toMatchObject({ code: 'validation_stale' });
    expect((await f.service.getThread('wc_one', thread.id)).status).toBe('open');
  });

  it('rejects forged original capture receipts whose bytes disagree', async () => {
    const original = f.captures.get('capture_one')!;
    f.captures.set('capture_one', { ...original, sha256: nextRevision });
    await expect(f.service.createThread({ ...f.input, originalCaptureId: 'capture_one' }, 'human')).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
