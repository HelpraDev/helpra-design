import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { localized } from "./localizedCopy.js";
import { z } from "zod";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { isAuthRejectionError } from "./ApiError.js";
import { errorMessage, type DesignClient } from "./api.js";
import { identifyBrowserClient, isLoopbackOrigin } from "./identifyBrowserClient.js";
import {
  clearStoredTokenIfMatches,
  hasMatchingPersistentToken,
  isExplicitSignOutEvent,
  isPersistentTokenChangedEvent,
  readStoredToken,
  signOutStoredToken,
} from "./authStorage.js";
import { Connect } from "./Entry.js";
import { ContextMenuProvider } from "./ContextMenu.js";
import { Session } from "./Session.js";
import { createDisabledLazy, createRetryableLazy, LazyErrorBoundary } from "./lazyViews.js";
import { publicSandbox } from "./publicSandbox.js";

const LazyUpdateNotice = publicSandbox
  ? createDisabledLazy<typeof import("./UpdateNotice.js").UpdateNotice>()
  : createRetryableLazy(() => import("./UpdateNotice.js").then((m) => ({ default: m.UpdateNotice })));
import { Toast } from "./Toaster.js";
import { Button, Empty } from "./primitives.js";
import { Brand } from "./Brand.js";
import { useStartupReady } from "./StartupSplash.js";
import { registrySchema, type WorkingCopy } from "./homeModels.js";
export function App() {
  useWorkbenchLanguage();
  const [connection, setConnection] = useState<{
    client: DesignClient;
    copies: WorkingCopy[];
    persistent: boolean;
    token?: string;
  } | null>(null);
  const [reconnecting, setReconnecting] = useState(true);
  const [reconnectError, setReconnectError] = useState<{
    message: string;
    persistent: boolean;
    token?: string;
    trusted?: boolean;
  } | null>(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const reconnectPersistent = useRef(false);
  const reconnectToken = useRef<string | undefined>(undefined);
  const signedOutRef = useRef(false);
  const authGeneration = useRef(0);
  const activeReconnect = useRef<{
    controller: AbortController;
    persistent: boolean;
    token: string;
    attemptGen: number;
    identityPending: boolean;
  } | null>(null);

  const persistentValid =
    !connection?.persistent || hasMatchingPersistentToken(connection.token);
  const activeConnection = persistentValid ? connection : null;
  const errorValid =
    !reconnectError?.persistent ||
    hasMatchingPersistentToken(reconnectError.token);
  const activeReconnectError = errorValid ? reconnectError : null;
  useStartupReady(!reconnecting && !activeConnection);

  const authStateRef = useRef({
    connection: activeConnection,
    reconnectError: activeReconnectError,
  });
  authStateRef.current = {
    connection: activeConnection,
    reconnectError: activeReconnectError,
  };

  useEffect(() => {
    if (persistentValid && errorValid) return;
    authGeneration.current += 1;
    reconnectPersistent.current = false;
    reconnectToken.current = undefined;
    if (!errorValid) setReconnectError(null);
    if (!persistentValid) setConnection(null);
    setReconnecting(false);
  }, [persistentValid, errorValid]);

  useEffect(() => {
    const stored = readStoredToken();
    if (!stored && signedOutRef.current) {
      reconnectPersistent.current = false;
      reconnectToken.current = undefined;
      setReconnecting(false);
      setReconnectError(null);
      return;
    }
    const attemptGen = ++authGeneration.current;
    reconnectPersistent.current = stored?.persistent ?? false;
    reconnectToken.current = stored?.token;
    setReconnecting(true);
    const controller = new AbortController();
    let cancelled = false;
    const entry = {
      controller,
      persistent: stored?.persistent ?? false,
      token: stored?.token ?? "",
      attemptGen,
      identityPending: true,
    };
    activeReconnect.current = entry;
    void (async () => {
      let trusted = false;
      try {
        const client = await identifyBrowserClient(stored?.token, location.origin, controller.signal);
        if (cancelled || authGeneration.current !== attemptGen) return;
        entry.identityPending = false;
        trusted = client.identity?.authMode === "trusted_local" || client.identity?.authMode === "electron_embed";
        if (trusted) {
          entry.persistent = false;
          reconnectPersistent.current = false;
          reconnectToken.current = undefined;
          if (stored) clearStoredTokenIfMatches(stored.token, stored.persistent);
        }
        const credential = trusted ? null : stored;
        if (credential?.persistent && !hasMatchingPersistentToken(credential.token)) return;
        const result = await client.operation(
          "design_list_projects",
          {},
          registrySchema,
          controller.signal,
        );
        const latest = readStoredToken();
        if (
          cancelled ||
          authGeneration.current !== attemptGen ||
          (credential &&
            (!latest ||
              latest.token !== credential.token ||
              latest.persistent !== credential.persistent))
        )
          return;
        setConnection((previous) => {
          if (cancelled || authGeneration.current !== attemptGen)
            return previous;
          if (credential) {
            const current = readStoredToken();
            if (
              !current ||
              current.token !== credential.token ||
              current.persistent !== credential.persistent
            )
              return null;
          }
          return {
            client,
            copies: result.projects,
            persistent: credential?.persistent ?? false,
            ...(credential ? { token: credential.token } : {}),
          };
        });
        setReconnectError(null);
      } catch (reason) {
        if (cancelled || authGeneration.current !== attemptGen) return;
        if (trusted) {
          setReconnectError({ message: errorMessage(reason), persistent: false, trusted });
          return;
        }
        if (!stored) {
          reconnectPersistent.current = false;
          reconnectToken.current = undefined;
          setReconnectError(null);
          return;
        }
        const latest = readStoredToken();
        if (
          stored.persistent &&
          (!latest || !latest.persistent || latest.token !== stored.token)
        ) {
          reconnectPersistent.current = false;
          reconnectToken.current = undefined;
          setReconnectError(null);
          return;
        }
        if (isAuthRejectionError(reason)) {
          clearStoredTokenIfMatches(stored.token, stored.persistent);
          reconnectPersistent.current = false;
          reconnectToken.current = undefined;
          setReconnectError(null);
          return;
        }
        setReconnectError({
          message: errorMessage(reason),
          persistent: stored.persistent,
          token: stored.persistent ? stored.token : undefined,
        });
      } finally {
        if (activeReconnect.current?.attemptGen === attemptGen) activeReconnect.current = null;
        if (!cancelled && authGeneration.current === attemptGen)
          setReconnecting(false);
      }
    })();
    return () => {
      cancelled = true;
      if (activeReconnect.current?.attemptGen === attemptGen) activeReconnect.current = null;
      controller.abort();
    };
  }, [reconnectAttempt]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const current = authStateRef.current;
      const inflight = activeReconnect.current;

      const persistentConnection = Boolean(current.connection?.persistent);
      const persistentInflight = Boolean(inflight?.persistent);
      const persistentError = Boolean(current.reconnectError?.persistent);
      const persistentPending =
        !current.connection &&
        !inflight &&
        !current.reconnectError &&
        reconnectPersistent.current;

      if (
        !persistentConnection &&
        !persistentInflight &&
        !persistentError &&
        !persistentPending
      )
        return;

      const trackedToken = persistentConnection
        ? current.connection?.token
        : persistentInflight
          ? inflight?.token
          : persistentError
            ? current.reconnectError?.token
            : reconnectToken.current;

      const explicitSignOut = isExplicitSignOutEvent(event);
      if (!explicitSignOut && !isPersistentTokenChangedEvent(event, trackedToken)) return;
      // Before identity resolves, another tab may have cleared a stale key on a trusted service.
      if (
        !explicitSignOut &&
        inflight?.persistent &&
        inflight.identityPending &&
        event.newValue === null &&
        isLoopbackOrigin(location.origin)
      )
        return;

      authGeneration.current += 1;
      if (persistentInflight && inflight) {
        activeReconnect.current = null;
        inflight.controller.abort();
      }
      reconnectPersistent.current = false;
      reconnectToken.current = undefined;
      setReconnectError((previous) => (previous?.persistent ? null : previous));
      setReconnecting(false);
      setConnection((previous) => (previous?.persistent ? null : previous));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const signOut = useCallback(async () => {
    if (activeConnection?.client.identity?.mode === "remote") {
      try { await activeConnection.client.requestJson("/api/auth/session", { method: "DELETE" }, z.unknown()); }
      catch (error) {
        setConnection(null);
        setReconnectError({ message: errorMessage(error), persistent: false, trusted: false });
        return;
      }
    }
    signedOutRef.current = true;
    authGeneration.current += 1;
    activeReconnect.current?.controller.abort();
    activeReconnect.current = null;
    signOutStoredToken();
    reconnectPersistent.current = false;
    reconnectToken.current = undefined;
    setReconnectError(null);
    setReconnecting(false);
    setConnection(null);
  }, [activeConnection]);
  if (reconnecting && !activeReconnectError) return null;
  if (!activeConnection && activeReconnectError) {
    return (
      <main className="loading-screen">
        <Brand />
        <Empty
          icon="refresh"
          title={localized("Не удалось подключиться к сервису")}
          action={!activeReconnectError.trusted && <Button variant="ghost" icon="logout" onClick={signOut}>
            {localized("Выйти")}
          </Button>}
        />
        <Toast tone="error">
          <span className="toast-message">{activeReconnectError.message}</span>
          <div className="toast-actions">
            <Button variant="ghost" disabled={reconnecting} onClick={() => setReconnectAttempt((attempt) => attempt + 1)}>{localized("Повторить")}</Button>
          </div>
        </Toast>
      </main>
    );
  }
  return (
    <ContextMenuProvider host={activeConnection?.client.host}>
      {activeConnection ? (
        <>
          <Session client={activeConnection.client} copies={activeConnection.copies} onSignOut={signOut} />
          <LazyErrorBoundary onRetry={LazyUpdateNotice.reset} fallback={() => null}>
            <Suspense fallback={null}>
              <LazyUpdateNotice.Component client={activeConnection.client} />
            </Suspense>
          </LazyErrorBoundary>
        </>
      ) : (
        <Connect
          onConnect={(client, copies, persistent) => {
            signedOutRef.current = false;
            authGeneration.current += 1;
            activeReconnect.current?.controller.abort();
            activeReconnect.current = null;
            const stored = persistent ? readStoredToken() : null;
            const activePersistent = Boolean(persistent && stored?.persistent);
            reconnectPersistent.current = activePersistent;
            reconnectToken.current = activePersistent ? stored?.token : undefined;
            setReconnectError(null);
            setConnection({
              client,
              copies,
              persistent: activePersistent,
              token: activePersistent ? stored?.token : undefined,
            });
          }}
        />
      )}
    </ContextMenuProvider>
  );
}
