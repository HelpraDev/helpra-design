import { afterEach, describe, expect, test, vi } from "vitest";
import { DesignClient } from "../../src/ui/api.js";
import { loadTopology } from "../../src/ui/loadTopology.js";
import { createProjectRefresh } from "../../src/ui/projectRefresh.js";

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
    const timer = setInterval(() => void session.refresh("poll"), 12000);

    await vi.advanceTimersByTimeAsync(180000);
    expect(read).toHaveBeenCalledTimes(1);
    pending.resolve(true);
    await expect(loading).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(11999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);

    clearInterval(timer);
    session.dispose();
  });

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

  test("pagination still rejects a different content revision", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({
            ok: true,
            data: { ...context, nextCursor: "page-two" },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            ok: true,
            data: { ...context, contentRevision: "revision-two" },
          }),
        ),
    );
    const client = new DesignClient(
      "synthetic-fixture-key",
      "https://control.example.test",
    );
    await expect(loadTopology(client, context.workingCopyId)).rejects.toThrow(
      "Структура изменилась во время загрузки. Обновите проект.",
    );
  });
});
