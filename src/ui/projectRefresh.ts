export function createProjectRefresh(
  read: (signal: AbortSignal, reason: "change" | "poll") => Promise<boolean>,
) {
  let disposed = false;
  let active:
    | {
        controller: AbortController;
        promise: Promise<boolean>;
      }
    | undefined;
  let followUp: Promise<boolean> | undefined;

  function refresh(reason: "change" | "poll" = "change"): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    if (active) {
      if (reason === "poll") return active.promise;
      followUp ??= active.promise.then(readAgain, readAgain);
      return followUp;
    }
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(async () => {
        if (disposed) return false;
        const result = await read(controller.signal, reason);
        return !disposed && result;
      })
      .finally(() => {
        // A failed scene read must also cancel its unfinished parallel requests.
        controller.abort();
        active = undefined;
      });
    active = { controller, promise };
    return promise;
  }

  function readAgain(): Promise<boolean> {
    followUp = undefined;
    return refresh();
  }

  return {
    refresh,
    dispose() {
      disposed = true;
      active?.controller.abort();
    },
  };
}
