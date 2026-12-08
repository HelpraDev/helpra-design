import { localized } from "./localizedCopy.js";

export const projectRefreshTimeoutMs = 12_000;
export const topologyContinuationTimeoutMs = 30_000;

export type ProjectRefreshRead = (signal: AbortSignal, reason: "change" | "poll",
  continueInBackground: () => void) => Promise<boolean>;

interface ActiveRefresh {
  reason: Parameters<ProjectRefreshRead>[1];
  controller: AbortController;
  promise: Promise<boolean>;
  adoptReplacement: (replacement: Promise<boolean>) => void;
  restartableOnNavigation: boolean;
  background: boolean;
  followUp?: Promise<boolean>;
  replacement?: Promise<boolean>;
}

export function createProjectRefresh(
  read: ProjectRefreshRead,
) {
  let disposed = false;
  let active: ActiveRefresh | undefined;

  function refresh(reason: "change" | "poll" = "change"): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    const current = active;
    if (!current) return startRead(reason);
    if (reason === "poll") return current.promise;
    if (current.background) return replaceRead(current);
    // An explicit source change supersedes a stale background poll immediately.
    if (current.reason === "poll") current.controller.abort();
    const readAgain = () => current.replacement ?? refresh();
    return current.followUp ??= current.promise.then(readAgain, readAgain);
  }

  function replaceRead(previous: ActiveRefresh): Promise<boolean> {
    const replacement = startRead("change", true);
    previous.replacement = replacement;
    previous.adoptReplacement(replacement);
    previous.controller.abort();
    return replacement;
  }

  function startRead(reason: ActiveRefresh["reason"], restartableOnNavigation = false): Promise<boolean> {
    const controller = new AbortController();
    const abortForTimeout = () => {
      controller.abort(new DOMException(localized("Сервис не успел обновить проект. Повторите попытку."), "TimeoutError"));
    };
    let timer = setTimeout(abortForTimeout, projectRefreshTimeoutMs);
    const continueInBackground = () => {
      if (active?.controller !== controller || controller.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(abortForTimeout, topologyContinuationTimeoutMs);
      active.background = true;
      active.restartableOnNavigation = true;
    };
    const result = Promise.resolve()
      .then(async () => {
        if (disposed || controller.signal.aborted) return false;
        const result = await read(controller.signal, reason, continueInBackground);
        return !controller.signal.aborted && result;
      })
      .finally(() => {
        clearTimeout(timer);
        // A failed scene read must also cancel its unfinished parallel requests.
        controller.abort();
        if (active?.controller === controller) active = undefined;
      });
    // Settle pending callers from the successor, even if the old transport
    // finishes its abort before or after the replacement completes.
    let adoptReplacement!: ActiveRefresh["adoptReplacement"];
    const promise = new Promise<boolean>((resolve, reject) => {
      adoptReplacement = resolve;
      void result.then(resolve, reject);
    });
    active = { reason, controller, promise, adoptReplacement, restartableOnNavigation, background: false };
    return promise;
  }

  return {
    refresh,
    restartNavigationRead() {
      const previous = active;
      if (disposed || !previous?.restartableOnNavigation) return false;
      void replaceRead(previous);
      return true;
    },
    dispose() {
      disposed = true;
      active?.controller.abort();
    },
  };
}
