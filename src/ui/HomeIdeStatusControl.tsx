import { Button as UiButton } from "@helpra/ui/primitives";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { ideProviderIdSchema, ideStatusPath, type IdeProviderId } from "../contracts/agent-providers.js";
import { activeIde, activeIdeProviders, ideProvider } from "../shared/ide-selection.js";
import { AgentPopover, focusPickerOption } from "./AgentPopover.js";
import { BridgeConnectionHelp, bridgeCopy } from "./BridgeConnectionHelp.js";
import { agentDeliveryCopy, providerLabel } from "./agentDeliveryCopy.js";
import type { DesignClient } from "./api.js";
import { useCanvasSurface } from "./external/canvas-surface.js";
import { Icon } from "./primitives.js";
import { explicitIde, sessionIdePreference } from "./sessionIdePreference.js";
import { useBridgePresence } from "./useBridgePresence.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

const providersSchema = z.array(ideProviderIdSchema);
const DISCOVERY_TIMEOUT_MS = 10_000;
const DISCOVERY_POLL_MS = 12_000;
const DISCOVERY_CONFIRM_MS = 1_500;

function retainProviders(previous: IdeProviderId[] | undefined, next: IdeProviderId[]): IdeProviderId[] | undefined {
  return previous?.length && !next.length ? previous : undefined;
}

export interface LocalHomeIdePoller {
  readonly trigger: (revalidate?: boolean) => void;
  readonly onVisibilityChange: () => void;
  readonly onFocus: () => void;
  readonly dispose: () => void;
}

export function createLocalHomeIdePoller(
  readProviders: (signal: AbortSignal, revalidate: boolean) => Promise<IdeProviderId[]>,
  onProviders: (providers: readonly IdeProviderId[]) => void,
): LocalHomeIdePoller {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: IdeProviderId[] | undefined;
  let inFlight = false;
  let pendingRefresh = false;
  let pendingRevalidate = false;
  let requestSeq = 0;
  let appliedSeq = 0;

  const clearPollTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  async function drain(initialRevalidate: boolean): Promise<void> {
    inFlight = true;
    let nextRevalidate: boolean | undefined = initialRevalidate;
    try {
      while (nextRevalidate !== undefined) {
        if (controller.signal.aborted) return;
        if (typeof document !== "undefined" && document.hidden) return;
        clearPollTimer();
        const revalidate = nextRevalidate;
        nextRevalidate = undefined;
        const seq = ++requestSeq;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
        const next = await readProviders(signal, revalidate).catch(() => []);
        if (controller.signal.aborted) return;
        let retained: IdeProviderId[] | undefined;
        if (seq > appliedSeq) {
          appliedSeq = seq;
          retained = retainProviders(previous, next);
          previous = next;
          onProviders(retained ?? next);
        }
        if (pendingRefresh) {
          nextRevalidate = pendingRevalidate;
          pendingRefresh = false;
          pendingRevalidate = false;
          continue;
        }
        if (typeof document === "undefined" || !document.hidden) {
          clearPollTimer();
          timer = setTimeout(() => trigger(false), retained ? DISCOVERY_CONFIRM_MS : DISCOVERY_POLL_MS);
        }
      }
    } finally {
      inFlight = false;
    }
  }

  const trigger = (revalidate = false) => {
    if (controller.signal.aborted) return;
    if (typeof document !== "undefined" && document.hidden) return;
    if (inFlight) {
      pendingRefresh = true;
      pendingRevalidate ||= revalidate;
      return;
    }
    void drain(revalidate);
  };

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.hidden) {
      clearPollTimer();
      pendingRefresh = false;
      pendingRevalidate = false;
    } else {
      trigger(true);
    }
  };

  const onFocus = () => {
    trigger(true);
  };

  const dispose = () => {
    controller.abort();
    clearPollTimer();
    pendingRefresh = false;
    pendingRevalidate = false;
  };

  return { trigger, onVisibilityChange, onFocus, dispose };
}

function useLocalHomeIdes(client?: DesignClient): {
  providers: readonly IdeProviderId[] | undefined;
  refresh: (revalidate?: boolean) => void;
} {
  const [providers, setProviders] = useState<readonly IdeProviderId[]>();
  const triggerRef = useRef<(revalidate?: boolean) => void>(() => {});
  useEffect(() => {
    if (!client) {
      triggerRef.current = () => {};
      return;
    }
    const poller = createLocalHomeIdePoller(
      (signal, revalidate) => client.requestJson(ideStatusPath, { method: "GET", signal, revalidate }, providersSchema),
      setProviders,
    );
    triggerRef.current = poller.trigger;
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", poller.onVisibilityChange);
    if (typeof window !== "undefined") window.addEventListener("focus", poller.onFocus);
    poller.trigger(false);
    return () => {
      triggerRef.current = () => {};
      poller.dispose();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", poller.onVisibilityChange);
      if (typeof window !== "undefined") window.removeEventListener("focus", poller.onFocus);
    };
  }, [client]);
  const refresh = useCallback((revalidate = false) => {
    triggerRef.current(revalidate);
  }, []);
  return { providers, refresh };
}

const noHost = () => null;
const noopSubscribe = () => () => {};

function useLocalNativeAgent(client?: DesignClient) {
  const host = useSyncExternalStore(client?.host?.subscribe ?? noopSubscribe, client?.host?.snapshot ?? noHost, noHost);
  const active = host?.capabilities.sendToAgent ? host.activeAgent : undefined;
  return active && host
    ? {
        providerId: "host" as const,
        instanceId: host.host === "orca" ? "orca-host" : "desktop-host",
        targetRef: active.id,
      }
    : undefined;
}

/** Lightweight Home IDE status control that avoids pulling canvas comment-delivery modules into Home. */
export function HomeIdeStatusControl({ client }: { client: DesignClient }) {
  const { language } = useWorkbenchLanguage();
  const { visible } = useCanvasSurface();
  const copy = agentDeliveryCopy[language];
  const bridge = bridgeCopy[language];
  const personal = client.identity?.mode === "external";
  const local = client.identity?.mode === "local";
  const localHome = !personal;
  const presence = useBridgePresence(personal && visible ? client : undefined);
  const { providers: localProviders, refresh: refreshLocalIdes } = useLocalHomeIdes(localHome ? client : undefined);
  const native = useLocalNativeAgent(localHome ? client : undefined);
  const pref = sessionIdePreference(client);
  const sessionIde = useSyncExternalStore(pref.subscribe, pref.snapshot, pref.snapshot);
  const detected = personal
    ? activeIdeProviders(presence?.targets ?? [])
    : ideProviderIdSchema.options.filter(provider => localProviders?.includes(provider) || (native && ideProvider(native) === provider));
  const selected = activeIde(detected, explicitIde(sessionIde));
  const loading = personal ? presence === undefined : localHome && localProviders === undefined;
  const offline = !loading && !selected && (personal ? !presence?.connected : local);
  const command = offline ? (personal ? "helpra-design bridge --origin " + (presence?.origin ?? client.origin) : "helpra-design bridge") : undefined;
  const status = selected ? "detected" : loading ? "loading" : "none";
  const label = selected ? copy.activeIde + ": " + providerLabel(selected) : loading ? bridge.loading : offline ? bridge.offline : copy.noActive;
  const tone = status === "none" ? "offline" : status;

  const handleOpenChange = useCallback((open: boolean) => {
    if (open && localHome) refreshLocalIdes(true);
  }, [localHome, refreshLocalIdes]);

  return <AgentPopover label={label} title={copy.home} tooltip={label} status={status} connectionHelp={Boolean(command)}
    onOpenChange={handleOpenChange}
    triggerContent={<span className={"service-dot " + tone} aria-hidden="true" />}>
    {close => <>
      <div className="ide-picker-title">{copy.home}</div>
      {detected.length > 0 ? (
        <div className="ide-picker-list" role="radiogroup" aria-label={copy.ide} onKeyDown={focusPickerOption}>
          {detected.map(provider => <UiButton variant="ghost" size="sm" key={provider} type="button" role="radio" aria-checked={provider === selected}
            className={"ide-picker-option" + (provider === selected ? " selected" : "")}
            onClick={() => { sessionIdePreference(client).select(provider); close(); }}>
            <span className="ide-picker-option-copy"><strong>{providerLabel(provider)}</strong></span>
            {provider === selected && <Icon name="check" size={14} />}
          </UiButton>)}
        </div>
      ) : <p className="agent-picker-hint">{loading ? bridge.loading : copy.noActive}</p>}
      {command && <BridgeConnectionHelp command={command} />}
    </>}
  </AgentPopover>;
}
