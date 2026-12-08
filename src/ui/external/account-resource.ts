import { useCallback, useRef, useState } from "react";
import type { z } from "zod";
import { useAccountRequest } from "./account-api.js";
import { useCachedResource } from "./resource-cache.js";
import { useAccountFeedback } from "./AccountFeedback.js";
import { useSettingsStartupRead } from "./SettingsStartup.js";

export function useAccountResource<T>(path: string | undefined, schema: z.ZodType<T>, refresh: number | string = 0,
  { pollMs, cacheKey = path }: { pollMs?: number; cacheKey?: string } = {}) {
  const request = useAccountRequest();
  const read = useCallback((signal: AbortSignal) => request(path ?? "", schema, { signal }), [path, schema, request]);
  const state = useCachedResource(path && cacheKey, schema, read, refresh, pollMs);
  useSettingsStartupRead(state.loading);
  return state;
}

export function useAccountAction(feedback: "inline" | "toast" = "inline") {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ error: unknown }>();
  const running = useRef(false);
  const notify = useAccountFeedback();
  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailure(undefined);
    try { await action(); }
    catch (error) {
      if (feedback === "toast" && notify) notify(error);
      else setFailure({ error });
    }
    finally { running.current = false; setBusy(false); }
  }
  return { busy, failure, run };
}
