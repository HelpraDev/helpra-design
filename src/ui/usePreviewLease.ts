import { browserUuid } from '../shared/browser-uuid.js';
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { previewLeaseHeartbeatMs, type PreviewLeaseInput } from "../contracts/preview-lease.js";
import type { RenderRecord } from "../contracts/render.js";
import type { DesignClient } from "./api.js";
import { renderSchema } from "./models.js";
import { publicSandbox } from "./publicSandbox.js";
import { createPreviewNavigationRetry } from "./previewNavigationRetry.js";

export const PreviewLeaseClient = createContext<DesignClient | undefined>(undefined);

async function renewMount(client: DesignClient, record: RenderRecord, signal: AbortSignal): Promise<RenderRecord> {
  const { workingCopyId, artboardId, contentRevision, viewport, theme, scenario } = record;
  const fresh = await client.operation("design_render", {
    workingCopyId, artboardId, contentRevision, viewport, theme, scenario,
  }, renderSchema, signal);
  if (fresh.status !== "ready" || fresh.workingCopyId !== workingCopyId || fresh.artboardId !== artboardId ||
      fresh.contentRevision !== contentRevision || !fresh.previewUrl || !fresh.displayLeaseKey) throw new Error("Preview unavailable");
  return fresh;
}

/** Each iframe opens its own read URL and leases only the document it displays. */
export function usePreviewLease(record: RenderRecord, onUnavailable: () => void,
  onRecoveredRender?: (previous: RenderRecord, recovered: RenderRecord) => void) {
  const client = useContext(PreviewLeaseClient);
  const handler = useRef(onUnavailable);
  const publishRecovery = useRef(onRecoveredRender);
  const verify = useRef<() => void>(undefined);
  const retryNavigation = useRef<() => boolean>(undefined);
  const confirmOpen = useRef<(url: string | undefined) => void>(undefined);
  const [mounted, setMounted] = useState<{ source: RenderRecord; document: RenderRecord }>();
  handler.current = onUnavailable;
  publishRecovery.current = onRecoveredRender;
  const external = Boolean(record.displayLeaseKey && record.previewUrl && client?.updateDisplayLease && !publicSandbox);
  useEffect(() => {
    if (!record.previewUrl || publicSandbox || !client?.updateDisplayLease) return;
    const update = client.updateDisplayLease.bind(client);
    const lifetime = new AbortController();
    let pending: Promise<void> | undefined;
    let input: PreviewLeaseInput | undefined;
    let candidate = record;
    let registered = false;
    let retryRequested = false;
    const navigation = createPreviewNavigationRetry();
    let unavailable = false;
    const markUnavailable = () => {
      if (!lifetime.signal.aborted && !unavailable) { unavailable = true; handler.current(); }
    };
    const release = (lease: PreviewLeaseInput) => update({ ...lease, release: true }).catch(() => undefined);
    const register = async (document: RenderRecord): Promise<boolean> => {
      const url = new URL(document.previewUrl ?? '');
      const grant = /^\/p\/([A-Za-z0-9_-]{43})(\/renders\/.+)$/.exec(url.pathname);
      const leaseId = input?.leaseId ?? browserUuid();
      const assets = external && grant?.[1] && grant[2] && document.displayLeaseKey;
      const lease: PreviewLeaseInput = {
        workingCopyId: document.workingCopyId, renderId: document.renderId, leaseId, release: false,
        ...(document.displayLeaseKey && { displayKey: document.displayLeaseKey }),
        ...(grant?.[1] && { grant: grant[1] }), ...(assets && { assets: true }),
      };
      input = lease;
      const status = await update(lease);
      if (external && status === 410) { input = undefined; return false; }
      if (status === 404) { if (!external) markUnavailable(); return !external; }
      registered = status === 204;
      if (status === 204 && assets && !lifetime.signal.aborted) {
        url.pathname = `/p/${grant[1]}/view/${leaseId}${grant[2]}`;
        navigation.navigate(url.href);
        setMounted({ source: record, document: { ...document, previewUrl: url.href } });
      }
      return true;
    };
    const replaceDocument = async () => {
      retryRequested = false;
      candidate = await renewMount(client, record, lifetime.signal);
      if (lifetime.signal.aborted) return;
      if (candidate.renderId !== record.renderId && publishRecovery.current) {
        unavailable = true;
        publishRecovery.current(record, candidate);
        return;
      }
      const previous = input;
      input = undefined;
      registered = false;
      if (previous) void release(previous);
      await register(candidate);
    };
    const heartbeat = () => {
      if (unavailable || lifetime.signal.aborted) return;
      pending ??= (async () => {
        if (!registered || !input) {
          const expired = external && candidate.previewExpiresAt &&
            Date.parse(candidate.previewExpiresAt) <= (client.serviceTime ?? Date.now()) + 2000;
          if (expired || !await register(candidate)) await replaceDocument();
          return;
        }
        const navigationFailed = retryRequested && input.assets;
        const status = await update(navigationFailed ? { ...input, navigationFailed: true } : input);
        if (external && (status === 410 || status === 404 || status === 204 && navigationFailed)) await replaceDocument();
        else if (status === 404) markUnavailable();
      })().catch(() => undefined).finally(() => { pending = undefined; });
    };
    verify.current = heartbeat;
    confirmOpen.current = navigation.confirmOpen;
    retryNavigation.current = () => {
      if (!external || unavailable || lifetime.signal.aborted || !navigation.retry()) return false;
      retryRequested = true;
      if (pending) void pending.then(() => { if (retryRequested) heartbeat(); });
      else heartbeat();
      return true;
    };
    heartbeat();
    const timer = window.setInterval(heartbeat, previewLeaseHeartbeatMs);
    window.addEventListener("pageshow", heartbeat);
    window.addEventListener("online", heartbeat);
    document.addEventListener("visibilitychange", heartbeat);
    return () => {
      lifetime.abort();
      verify.current = undefined;
      retryNavigation.current = undefined;
      confirmOpen.current = undefined;
      window.clearInterval(timer);
      window.removeEventListener("pageshow", heartbeat);
      window.removeEventListener("online", heartbeat);
      document.removeEventListener("visibilitychange", heartbeat);
      void Promise.resolve(pending).then(() => input && release(input));
    };
  }, [client, external, record]);
  return { document: external ? mounted?.source === record ? mounted.document : undefined : record,
    verify: () => verify.current?.(), retryNavigation: () => retryNavigation.current?.() ?? false,
    confirmOpen: (url: string | undefined) => confirmOpen.current?.(url) };
}
