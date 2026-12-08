import { afterEach, describe, expect, test, vi } from "vitest";
import { DesignClient } from "../../src/ui/api.js";
import { loadTopology } from "../../src/ui/loadTopology.js";
import { createProjectRefresh, topologyContinuationTimeoutMs, type ProjectRefreshRead } from "../../src/ui/projectRefresh.js";

function deferred<T>() {
  // Promise invokes its executor synchronously, before this function returns.
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((fulfill, fail) => {
    resolve = fulfill;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("working-copy refresh ownership", () => {
  test("periodic ticks during a slow load are dropped without a follow-up backlog", async () => {
    vi.useFakeTimers();
    const pending = deferred<boolean>();
    const read = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(true);
    const session = createProjectRefresh(read);
    const loading = session.refresh();
    const timer = setInterval(() => void session.refresh("poll"), 1000);

    await vi.advanceTimersByTimeAsync(8000);
    expect(read).toHaveBeenCalledTimes(1);
    pending.resolve(true);
    await expect(loading).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);

    clearInterval(timer);
    session.dispose();
  });

  test("a stalled read is aborted and releases the queued refresh", async () => {
    vi.useFakeTimers();
    const read = vi.fn<(signal: AbortSignal) => Promise<boolean>>()
      .mockImplementationOnce(signal => new Promise(resolve => {
        signal.addEventListener("abort", () => resolve(false), { once: true });
      }))
      .mockResolvedValueOnce(true);
    const session = createProjectRefresh(read);
    const stalled = session.refresh();
    const queued = session.refresh();
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(stalled).resolves.toBe(false);
    await expect(queued).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0]?.[0].reason).toMatchObject({ name: "TimeoutError" });
    session.dispose();
  });

  test("a background continuation survives the initial timer and stays owned by its session", async () => {
    vi.useFakeTimers();
    const pending = deferred<boolean>();
    const read = vi.fn<ProjectRefreshRead>().mockImplementation((signal, _reason, continueInBackground) => {
      continueInBackground();
      signal.addEventListener("abort", () => pending.resolve(false), { once: true });
      return pending.promise;
    });
    const session = createProjectRefresh(read);
    const loading = session.refresh();
    await vi.advanceTimersByTimeAsync(14_000);
    const signal = read.mock.calls[0]?.[0];
    expect(signal?.aborted).toBe(false);
    session.dispose();
    expect(signal?.aborted).toBe(true);
    await expect(loading).resolves.toBe(false);
  });

  test("each background topology page has its own timeout and releases ownership for retry", async () => {
    vi.useFakeTimers();
    const pending = deferred<boolean>();
    let nextPage!: () => void;
    const read = vi.fn<ProjectRefreshRead>().mockImplementationOnce((signal, _reason, continueInBackground) => {
      nextPage = continueInBackground;
      nextPage();
      signal.addEventListener("abort", () => pending.resolve(false), { once: true });
      return pending.promise;
    }).mockResolvedValueOnce(true);
    const session = createProjectRefresh(read);
    const loading = session.refresh();
    await vi.advanceTimersByTimeAsync(14_000);
    const signal = read.mock.calls[0]?.[0];
    expect(signal?.aborted).toBe(false);
    nextPage();
    await vi.advanceTimersByTimeAsync(topologyContinuationTimeoutMs - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
    await expect(loading).resolves.toBe(false);
    await expect(session.refresh()).resolves.toBe(true);
    session.dispose();
  });

  test("a navigation read replaces background topology without waiting for its aborted response", async () => {
    const stale = deferred<boolean>();
    const fresh = deferred<boolean>();
    const read = vi.fn<ProjectRefreshRead>()
      .mockImplementationOnce((_signal, _reason, continueInBackground) => {
        continueInBackground();
        return stale.promise;
      })
      .mockReturnValueOnce(fresh.promise);
    const session = createProjectRefresh(read);
    const initial = session.refresh();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const poll = session.refresh("poll");
    expect(poll).toBe(initial);
    expect(session.restartNavigationRead()).toBe(true);
    expect(read.mock.calls[0]?.[0].aborted).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    const replacement = session.refresh("poll");
    stale.resolve(true);
    expect(session.refresh("poll")).toBe(replacement);
    expect(read.mock.calls[1]?.[0].aborted).toBe(false);
    fresh.resolve(true);
    await expect(replacement).resolves.toBe(true);
    await expect(initial).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    session.dispose();
  });

  test("an explicit refresh aborts background topology and returns the fresh read", async () => {
    const stale = deferred<boolean>();
    const fresh = deferred<boolean>();
    const read = vi.fn<ProjectRefreshRead>()
      .mockImplementationOnce((_signal, _reason, continueInBackground) => {
        continueInBackground();
        return stale.promise;
      })
      .mockReturnValueOnce(fresh.promise);
    const session = createProjectRefresh(read);
    const initial = session.refresh();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));

    const changed = session.refresh();
    expect(read.mock.calls[0]?.[0].aborted).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    fresh.resolve(true);
    await expect(changed).resolves.toBe(true);
    await expect(initial).resolves.toBe(true);
    stale.resolve(true);
    session.dispose();
  });

  test.each([true, false, new Error("replacement failed")])(
    "a mutation awaits the last navigation replacement and adopts its result (%s)",
    async outcome => {
      const background = deferred<boolean>();
      const mutationRead = deferred<boolean>();
      const firstReplacement = deferred<boolean>();
      const finalReplacement = deferred<boolean>();
      const read = vi.fn<ProjectRefreshRead>()
        .mockImplementationOnce((_signal, _reason, continueInBackground) => {
          continueInBackground();
          return background.promise;
        })
        .mockReturnValueOnce(mutationRead.promise)
        .mockReturnValueOnce(firstReplacement.promise)
        .mockReturnValueOnce(finalReplacement.promise);
      const session = createProjectRefresh(read);
      const initial = session.refresh();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      const mutation = session.refresh();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      expect(session.restartNavigationRead()).toBe(true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
      expect(session.restartNavigationRead()).toBe(true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
      expect(read.mock.calls.slice(0, 3).map(([signal]) => signal.aborted)).toEqual([true, true, true]);
      expect(read.mock.calls[3]?.[0].aborted).toBe(false);

      const settled = vi.fn();
      void mutation.then(settled, settled);
      mutationRead.reject(new DOMException("replaced", "AbortError"));
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      const completions = [initial, mutation].map(response => outcome instanceof Error
        ? expect(response).rejects.toBe(outcome)
        : expect(response).resolves.toBe(outcome));
      if (outcome instanceof Error) finalReplacement.reject(outcome);
      else finalReplacement.resolve(outcome);
      await Promise.all(completions);
      firstReplacement.resolve(true);
      background.resolve(true);
      session.dispose();
    },
  );

  test("many change requests share one fresh follow-up and await its result", async () => {
    const initial = deferred<boolean>();
    const fresh = deferred<boolean>();
    const read = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(fresh.promise);
    const session = createProjectRefresh(read);
    const loading = session.refresh();
    const changed = session.refresh();
    expect(session.refresh()).toBe(changed);
    expect(session.refresh("poll")).toBe(loading);
    let changeFinished = false;
    void changed.then(() => {
      changeFinished = true;
    });

    initial.resolve(true);
    await expect(loading).resolves.toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(changeFinished).toBe(false);
    expect(session.refresh("poll")).not.toBe(changed);
    fresh.resolve(false);
    await expect(changed).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
    session.dispose();
  });

  test("switching copies aborts old ownership and loads the new copy before the old response", async () => {
    const stale = deferred<boolean>();
    const oldRead = vi
      .fn<(signal: AbortSignal) => Promise<boolean>>()
      .mockReturnValue(stale.promise);
    const oldSession = createProjectRefresh(oldRead);
    const loading = oldSession.refresh();
    const queued = oldSession.refresh();
    await vi.waitFor(() => expect(oldRead).toHaveBeenCalledTimes(1));
    const oldSignal = oldRead.mock.calls[0]?.[0];
    oldSession.dispose();
    expect(oldSignal?.aborted).toBe(true);

    const newRead = vi.fn().mockResolvedValue(true);
    const newSession = createProjectRefresh(newRead);
    await expect(newSession.refresh()).resolves.toBe(true);
    expect(newRead).toHaveBeenCalledTimes(1);
    // Even a transport which ignores abort cannot turn a disposed load into success.
    stale.resolve(true);
    await expect(loading).resolves.toBe(false);
    await expect(queued).resolves.toBe(false);
    await expect(oldSession.refresh()).resolves.toBe(false);
    expect(oldRead).toHaveBeenCalledTimes(1);
    newSession.dispose();
  });

  test("a rejected read releases ownership, cancels sibling requests and permits retry", async () => {
    const failed = deferred<boolean>();
    const read = vi
      .fn<(signal: AbortSignal) => Promise<boolean>>()
      .mockReturnValue(failed.promise)
      .mockResolvedValueOnce(true);
    const session = createProjectRefresh(read);
    await expect(session.refresh()).resolves.toBe(true);
    const loading = session.refresh();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const signal = read.mock.calls[1]?.[0];
    const rejection = expect(loading).rejects.toThrow(
      "controlled read failure",
    );
    failed.reject(new Error("controlled read failure"));
    await rejection;
    expect(signal?.aborted).toBe(true);

    read.mockResolvedValueOnce(true);
    await expect(session.refresh()).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
    session.dispose();
  });

  test("a real change queued during a failure still performs one fresh read", async () => {
    const failed = deferred<boolean>();
    const read = vi
      .fn()
      .mockReturnValueOnce(failed.promise)
      .mockResolvedValue(true);
    const session = createProjectRefresh(read);
    const loading = session.refresh();
    const changed = session.refresh();
    expect(session.refresh()).toBe(changed);
    const rejection = expect(loading).rejects.toThrow(
      "controlled read failure",
    );
    failed.reject(new Error("controlled read failure"));
    await rejection;
    await expect(changed).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    session.dispose();
  });

  test("disposing before the initial microtask prevents any request", async () => {
    const read = vi.fn().mockResolvedValue(true);
    const session = createProjectRefresh(read);
    const loading = session.refresh();
    session.dispose();
    await expect(loading).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("cancelable revision-bound topology pages", () => {
  const context = {
    projectId: "project-refresh",
    workingCopyId: "copy-refresh",
    contentRevision: "revision-one",
    topology: { canvases: [], pages: [], artboards: [] },
  };

  test("all pages receive the owning signal and abort stops a pending continuation", async () => {
    const pending = deferred<Response>();
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          ok: true,
          data: { ...context, nextCursor: "page-two" },
        }),
      )
      .mockImplementationOnce((_input, init) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => pending.reject(signal.reason), {
          once: true,
        });
        return pending.promise;
      });
    vi.stubGlobal("fetch", request);
    const client = new DesignClient(
      "synthetic-fixture-key",
      "https://control.example.test",
    );
    const controller = new AbortController();
    const loading = loadTopology(
      client,
      context.workingCopyId,
      controller.signal,
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request.mock.calls.map(([, init]) => init?.signal)).toEqual([
      controller.signal,
      controller.signal,
    ]);
    const reason = new DOMException("Copy switched", "AbortError");
    const rejection = expect(loading).rejects.toBe(reason);
    controller.abort(reason);
    await rejection;
    expect(request).toHaveBeenCalledTimes(2);
  });

  const status = (data: unknown) => Response.json({ ok: true, data });
  const conflict = () => Response.json({ ok: false, error: { code: "source_conflict", message: "Concurrent edit" } }, { status: 409 });

  test("a revision conflict restarts from the first page and merges warning codes from all pages", async () => {
    const warning = { code: "topology_annotations_omitted", targetId: "page-other", severity: "warning", message: "Notes omitted" };
    const initial = { code: "checkpoint_unavailable", severity: "warning", message: "Pending checkpoint" };
    const current = { ...context, contentRevision: "revision-two", topologyIncomplete: true, warnings: [initial] };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(status({ ...context, topologyIncomplete: true }))
      .mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(status(current))
      .mockResolvedValueOnce(status({ ...current, topologyIncomplete: undefined, warnings: [initial, warning] }));
    vi.stubGlobal("fetch", request);
    const client = new DesignClient("synthetic-fixture-key", "https://control.example.test");
    await expect(loadTopology(client, context.workingCopyId)).resolves.toMatchObject({
      contentRevision: "revision-two", topologyIncomplete: undefined, warnings: [initial, warning],
    });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/operations/design_get_context", "/api/editor/topology", "/api/operations/design_get_context", "/api/editor/topology",
    ]);
  });

  test("continuous conflicts retain the last verified partial page after one restart", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(status({ ...context, nextCursor: "page-two" }))
      .mockResolvedValueOnce(status({ ...context, contentRevision: "revision-two" }))
      .mockResolvedValueOnce(conflict());
    vi.stubGlobal("fetch", request);
    const client = new DesignClient("synthetic-fixture-key", "https://control.example.test");
    await expect(loadTopology(client, context.workingCopyId)).resolves.toMatchObject({
      contentRevision: context.contentRevision, topologyIncomplete: true, nextCursor: undefined,
    });
    expect(request).toHaveBeenCalledTimes(3);
  });

  test("two first-page conflicts settle without an error when no topology has arrived", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => conflict());
    vi.stubGlobal("fetch", request);
    const client = new DesignClient("synthetic-fixture-key", "https://control.example.test");
    await expect(loadTopology(client, context.workingCopyId)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });
});
