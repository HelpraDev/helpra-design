import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplayBrowser } from '../../src/render/replay.js';
import { renderHarness } from './harness.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('renderer inspectDom cache and in-flight deduplication', () => {
  it('coalesces concurrent and repeated inspectDom calls on a ready render and clones filtered outputs', async () => {
    const harness = await renderHarness();
    try {
      const rendered = await harness.renderer.render({
        workingCopyId: harness.project.workingCopyId,
        artboardId: 'artboard-landing-desktop',
      });
      expect(rendered.status).toBe('ready');

      const inspectSpy = vi.spyOn(ReplayBrowser.prototype, 'inspect');

      // Concurrent calls for the same renderId should coalesce to a single browser.inspect call.
      const [all, primary, missing] = await Promise.all([
        harness.renderer.inspectDom({ renderId: rendered.renderId }),
        harness.renderer.inspectDom({
          renderId: rendered.renderId,
          nodeId: 'hero-primary-control',
        }),
        harness.renderer.inspectDom({
          renderId: rendered.renderId,
          nodeId: 'hero-primary-control',
          instanceId: 'nonexistent-instance',
        }),
      ]);

      expect(inspectSpy).toHaveBeenCalledTimes(1);
      expect(all.nodes.length).toBeGreaterThan(1);
      expect(primary.nodes).toHaveLength(1);
      expect(primary.nodes[0]?.nodeId).toBe('hero-primary-control');
      expect(missing.nodes).toEqual([]);

      // Mutating caller-returned data must not corrupt cached entries.
      const originalX = primary.nodes[0]!.rect.x;
      primary.nodes[0]!.rect.x = -9999;
      primary.nodes.push(primary.nodes[0]!);
      primary.warnings.length = 0;

      // Subsequent sequential call reuses the cache with clean cloned nodes & warnings.
      const cachedAgain = await harness.renderer.inspectDom({
        renderId: rendered.renderId,
        nodeId: 'hero-primary-control',
      });
      expect(inspectSpy).toHaveBeenCalledTimes(1);
      expect(cachedAgain.nodes).toHaveLength(1);
      expect(cachedAgain.nodes[0]?.rect.x).toBe(originalX);
      expect(cachedAgain.warnings.length).toBeGreaterThan(0);

      // Filtering by an existing instanceId matches accurately when present or absent.
      const withInstance = all.nodes.find((node) => node.instanceId !== undefined);
      if (withInstance) {
        const filtered = await harness.renderer.inspectDom({
          renderId: rendered.renderId,
          nodeId: withInstance.nodeId,
          instanceId: withInstance.instanceId,
        });
        expect(inspectSpy).toHaveBeenCalledTimes(1);
        expect(filtered.nodes.every((node) => node.instanceId === withInstance.instanceId)).toBe(true);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('does not cache uncontrolled scripted renders across sequential inspectDom calls', async () => {
    const harness = await renderHarness(async (root) => {
      await writeFile(
        path.join(root, 'src', 'landing.html'),
        '<!doctype html><html><body><button data-design-id="scripted-btn">Go</button><script>window.__TEST_CLOCK__ = Date.now();</script></body></html>',
      );
    });
    try {
      const rendered = await harness.renderer.render({
        workingCopyId: harness.project.workingCopyId,
        artboardId: 'artboard-landing-desktop',
      });
      expect(rendered.status).toBe('ready');
      expect(
        rendered.diagnostics.some(
          (entry) => entry.code === 'scripted_replay_uncontrolled',
        ),
      ).toBe(true);

      const inspectSpy = vi.spyOn(ReplayBrowser.prototype, 'inspect');

      // Concurrent calls still coalesce to 1 in-flight replay.
      const [first, second] = await Promise.all([
        harness.renderer.inspectDom({
          renderId: rendered.renderId,
          nodeId: 'scripted-btn',
        }),
        harness.renderer.inspectDom({ renderId: rendered.renderId }),
      ]);
      expect(inspectSpy).toHaveBeenCalledTimes(1);
      expect(first.nodes).toHaveLength(1);
      expect(second.nodes.length).toBeGreaterThanOrEqual(1);

      // A subsequent sequential call must replay again because the render is uncontrolled.
      const third = await harness.renderer.inspectDom({
        renderId: rendered.renderId,
        nodeId: 'scripted-btn',
      });
      expect(inspectSpy).toHaveBeenCalledTimes(2);
      expect(third.nodes).toHaveLength(1);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('shares the inspection policy with comment geometry and never reuses a prior uncontrolled sample', async () => {
    const harness = await renderHarness(async root => {
      await writeFile(path.join(root, 'src', 'landing.html'),
        '<!doctype html><body><button>Go</button><script>window.clock = Date.now();</script>');
    });
    try {
      const record = await harness.renderer.render({ workingCopyId: harness.project.workingCopyId,
        artboardId: 'artboard-landing-desktop' });
      expect(record.status).toBe('ready');
      expect(record.diagnostics.map(entry => entry.code)).toContain('scripted_replay_uncontrolled');
      let height = 100;
      const replay = vi.spyOn(ReplayBrowser.prototype, 'inspect').mockImplementation(async () => ({
        renderId: record.renderId, contentRevision: record.contentRevision, documentSize: { width: 100, height },
        nodes: [], warnings: [],
      }));
      const request = { renderId: record.renderId };
      await harness.renderer.prepareCommentGeometry?.(request);
      expect((await harness.renderer.inspectCommentGeometry(request)).documentSize?.height).toBe(100);
      height = 200;
      expect((await harness.renderer.inspectDom(request)).documentSize?.height).toBe(200);
      expect((await harness.renderer.inspectCommentGeometry(request)).documentSize?.height).toBe(200);
      expect(replay).toHaveBeenCalledTimes(3);
    } finally { await harness.close(); }
  }, 60_000);

  it('keeps in-flight deduplication intact while close() drains accepted inspectDom calls', async () => {
    const harness = await renderHarness();
    let closed = false;
    try {
      const rendered = await harness.renderer.render({
        workingCopyId: harness.project.workingCopyId,
        artboardId: 'artboard-landing-desktop',
      });
      expect(rendered.status).toBe('ready');

      let startedResolve = () => {};
      let releaseInspect = () => {};
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseInspect = resolve;
      });
      const originalInspect = ReplayBrowser.prototype.inspect;
      const inspectSpy = vi
        .spyOn(ReplayBrowser.prototype, 'inspect')
        .mockImplementation(async function (this: ReplayBrowser, record) {
          startedResolve();
          await gate;
          return originalInspect.call(this, record);
        });

      const first = harness.renderer.inspectDom({ renderId: rendered.renderId });
      await started;

      // Queue a second accepted lookup right before close() starts draining.
      const second = harness.renderer.inspectDom({
        renderId: rendered.renderId,
        nodeId: 'hero-primary-control',
      });
      const closing = harness.renderer.close();
      closed = true;

      // Calls submitted after close() must be rejected immediately.
      await expect(
        harness.renderer.inspectDom({ renderId: rendered.renderId }),
      ).rejects.toThrow('Renderer is closed');

      releaseInspect();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      await closing;

      expect(inspectSpy).toHaveBeenCalledTimes(1);
      expect(firstResult.nodes.length).toBeGreaterThan(1);
      expect(secondResult.nodes).toHaveLength(1);
      expect(secondResult.nodes[0]?.nodeId).toBe('hero-primary-control');
    } finally {
      if (!closed) await harness.close();
    }
  }, 60_000);

  it('does not launch a second replay for an uncontrolled scripted render after close() begins', async () => {
    const harness = await renderHarness(async (root) => {
      await writeFile(
        path.join(root, 'src', 'landing.html'),
        '<!doctype html><html><body><button data-design-id="scripted-btn">Go</button><script>window.__TEST_CLOCK__ = Date.now();</script></body></html>',
      );
    });
    let closed = false;
    try {
      const rendered = await harness.renderer.render({
        workingCopyId: harness.project.workingCopyId,
        artboardId: 'artboard-landing-desktop',
      });
      expect(rendered.status).toBe('ready');
      expect(
        rendered.diagnostics.some(
          (entry) => entry.code === 'scripted_replay_uncontrolled',
        ),
      ).toBe(true);

      let startedResolve = () => {};
      let releaseInspect = () => {};
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseInspect = resolve;
      });
      const fakeInspection = {
        renderId: rendered.renderId,
        contentRevision: rendered.contentRevision,
        nodes: [],
        warnings: [],
      };
      const inspectSpy = vi
        .spyOn(ReplayBrowser.prototype, 'inspect')
        .mockImplementation(async () => {
          startedResolve();
          await gate;
          return fakeInspection;
        });

      const first = harness.renderer.inspectDom({ renderId: rendered.renderId });
      await started;

      // Resolve the first replay, then synchronously queue a second accepted lookup and start close()
      // so the first replay clears pendingInspections before the second lookup resumes into inspectRender.
      releaseInspect();
      const second = harness.renderer.inspectDom({
        renderId: rendered.renderId,
        nodeId: 'scripted-btn',
      });
      const closing = harness.renderer.close();
      closed = true;

      const [firstOutcome, secondOutcome] = await Promise.allSettled([
        first,
        second,
      ]);
      await closing;

      expect(inspectSpy).toHaveBeenCalledTimes(1);
      expect(firstOutcome.status).toBe('fulfilled');
      if (secondOutcome.status === 'rejected') {
        expect(String(secondOutcome.reason)).toContain('Renderer is closed');
      }
    } finally {
      if (!closed) await harness.close();
    }
  }, 60_000);
});
