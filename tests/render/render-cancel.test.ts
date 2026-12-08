import { expect, test, vi } from 'vitest';
import { MAX_ACTIVE_RENDERS } from '../../src/render/index.js';
import { untilAborted } from '../../src/shared/until-aborted.js';
import { WorkBudget } from '../../src/shared/work-budget.js';
import { renderHarness } from './harness.js';

test('an active renderer request releases its key while the cancelled snapshot read is still waiting', async () => {
  const harness = await renderHarness();
  const { workspace, renderer, project } = harness;
  const input = { workingCopyId: project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: project.contentRevision };
  const open = workspace.openSnapshot.bind(workspace);
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const snapshot = vi.spyOn(workspace, 'openSnapshot').mockImplementationOnce(async (...args) => {
    await gate;
    return open(...args);
  });
  const controller = new AbortController();
  try {
    const result = renderer.render(input, controller.signal);
    const cancelled = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledOnce());
    controller.abort();
    await cancelled;
    await expect(renderer.render(input)).resolves.toMatchObject({ status: 'ready' });
    expect(snapshot).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await harness.close();
  }
}, 15_000);

test('nine cancelled renders retain their admission until outstanding token reads settle', async () => {
  const harness = await renderHarness();
  const { workspace, renderer, project } = harness;
  const input = { workingCopyId: project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: project.contentRevision };
  const open = workspace.openSnapshot.bind(workspace);
  const admission = vi.spyOn(WorkBudget.prototype, 'run');
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const releaseSiblings: Array<() => void> = [];
  let running = 0;
  let peak = 0;
  const snapshots = vi.spyOn(workspace, 'openSnapshot').mockImplementation(async (...args) => {
    const reader = await open(...args);
    return {
      ...reader,
      async readBytes(file) {
        if (file.endsWith('/tokens/semantic.light.tokens.json')) {
          // This read settles on abort while the foundation token read cannot.
          await new Promise<void>(resolve => releaseSiblings.push(resolve));
        }
        if (!file.endsWith('/tokens/foundation.tokens.json')) return reader.readBytes(file);
        running++;
        peak = Math.max(peak, running);
        try {
          await held;
          return await reader.readBytes(file);
        } finally { running--; }
      },
    };
  });
  try {
    for (let attempt = 0; attempt < 9; attempt++) {
      const controller = new AbortController();
      const cancelled = expect(renderer.render(input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => admission.mock.calls.length).toBe(attempt + 1);
      if (attempt < MAX_ACTIVE_RENDERS) {
        await expect.poll(() => running).toBe(attempt + 1);
        await expect.poll(() => releaseSiblings.length).toBe(attempt + 1);
      }
      controller.abort();
      releaseSiblings[attempt]?.();
      await cancelled;
    }
    expect(snapshots).toHaveBeenCalledTimes(MAX_ACTIVE_RENDERS);
    expect(running).toBe(MAX_ACTIVE_RENDERS);
    expect(peak).toBeLessThanOrEqual(MAX_ACTIVE_RENDERS);
    const closing = renderer.close();
    release();
    await closing;
    expect(running).toBe(0);
  } finally {
    release();
    for (const finish of releaseSiblings) finish();
    admission.mockRestore();
    await harness.close();
  }
}, 15_000);

test.each([false, true])('nine cancelled renders keep snapshot I/O within admission (cooperative: %s)', async cooperative => {
  const harness = await renderHarness();
  const { workspace, renderer, project } = harness;
  const input = { workingCopyId: project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: project.contentRevision };
  const open = workspace.openSnapshot.bind(workspace);
  const admission = vi.spyOn(WorkBudget.prototype, 'run');
  let running = 0;
  let peak = 0;
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const snapshot = vi.spyOn(workspace, 'openSnapshot').mockImplementation(async (copy, revision, options) => {
    running++;
    peak = Math.max(peak, running);
    try {
      await (cooperative ? untilAborted(held, options?.signal) : held);
      options?.signal?.throwIfAborted();
      return open(copy, revision, options);
    } finally { running--; }
  });
  try {
    for (let index = 0; index < 9; index++) {
      const controller = new AbortController();
      const cancelled = expect(renderer.render(input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => admission.mock.calls.length).toBe(index + 1);
      if (cooperative || index < MAX_ACTIVE_RENDERS) {
        await expect.poll(() => snapshot.mock.calls.length).toBe(index + 1);
      }
      controller.abort();
      await cancelled;
    }
    expect(peak).toBeLessThanOrEqual(MAX_ACTIVE_RENDERS);
    expect(snapshot).toHaveBeenCalledTimes(cooperative ? 9 : MAX_ACTIVE_RENDERS);
    let closed = false;
    const closing = renderer.close().then(() => { closed = true; });
    if (!cooperative) {
      expect(running).toBe(MAX_ACTIVE_RENDERS);
      expect(closed).toBe(false);
      release();
    }
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 1000 });
    await closing;
    expect(running).toBe(0);
  } finally {
    release();
    admission.mockRestore();
    await harness.close();
  }
}, 15_000);
