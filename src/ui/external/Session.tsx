import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { isExternalSettings, type ExternalUser } from "../../contracts/external-auth.js";
import { oauthPaths } from "../../contracts/external-credentials.js";
import { DesignClient } from "../api.js";
import { localized } from "../localizedCopy.js";
import { createRetryableLazy, LazyRouteSlot } from "../lazyViews.js";
import { ExternalHomeFrame } from "./ExternalHomeFrame.js";
import { AccountFeedback, useAccountFeedback } from "./AccountFeedback.js";
import { AccountSkeleton } from "../AccountSkeleton.js";
import { ResourceCacheContext, SessionResources, useResourceCache } from "./resource-cache.js";
import { editorScreen } from "../editorRouteMotion.js";
import { navigateExternal } from "./navigation.js";
import { connectExternalEvents, useProjectUnavailable } from './editor-events.js';
import { CanvasSurfaceContext } from './canvas-surface.js';
import { ExternalUserNameContext } from './user-name.js';
import { CanvasLoading } from '../CanvasLoading.js';
import { projectCatalogKey } from './project-catalog.js';
import { UpdateNotice } from '../UpdateNotice.js';

const LazyExternalHome = createRetryableLazy(() => import("./ExternalHome.js"));
const LazyAccountSettings = createRetryableLazy(() => import("./AccountSettings.js").then((m) => ({ default: m.AccountSettings })));
const LazyCliConsent = createRetryableLazy(() => import("./CliConsent.js").then((m) => ({ default: m.CliConsent })));

export function prepareExternalHome(): void {
  LazyExternalHome.preload();
}

type SessionProps = {
  route: URL; user: ExternalUser; csrfToken: string; onSignOut(): Promise<void>; publicPage: ReactNode;
  passwordChanged?: boolean;
  onSession(state: { user: ExternalUser; csrfToken: string } | null, passwordChanged?: boolean): void;
};

export function ExternalSession(props: SessionProps) {
  const [resources] = useState(() => new SessionResources());
  useEffect(() => () => resources.clear(), [resources]);
  return <ResourceCacheContext value={resources}><AccountFeedback>
    <ExternalUserNameContext value={props.user.name}>
      <SessionView {...props} />
    </ExternalUserNameContext>
  </AccountFeedback></ResourceCacheContext>;
}

function SessionView({ route, user, csrfToken, onSignOut, onSession, publicPage, passwordChanged }: SessionProps) {
  const resources = useResourceCache();
  const [busy, setBusy] = useState(false);
  const report = useAccountFeedback();
  const client = useMemo(() => new DesignClient("", location.origin, csrfToken, undefined, user.id), [csrfToken, user.id]);
  const [retained, setRetained] = useState<URL>();
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  const signOut = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try { await onSignOut(); }
    catch (error) { report?.(error); }
    finally { setBusy(false); }
  }, [busy, onSignOut, report]);

  const admin = user.globalRole === "Admin";
  const path = route.pathname;
  const visible = path === '/';
  const settings = isExternalSettings(path);
  const main = visible ? route : settings ? retained : undefined;
  const copy = main?.searchParams.get('workingCopyId');
  const unavailable = useProjectUnavailable(client);
  const lost = Boolean(copy && copy === unavailable);
  const [loadIdentity, setLoadIdentity] = useState<{ query?: string; startedAt: number }>(() => ({ query: main?.search, startedAt: performance.now() }));
  if (loadIdentity.query !== main?.search) setLoadIdentity({ query: main?.search, startedAt: performance.now() });
  const surface = useMemo(() => ({ visible, portal, loadingStartedAt: loadIdentity.startedAt }), [visible, portal, loadIdentity.startedAt]);
  useLayoutEffect(() => {
    if (lost) {
      resources.forget(projectCatalogKey);
      resources.forget('home:recents');
      setRetained(undefined);
      if (visible) navigateExternal('/', true);
    } else {
      if (unavailable) client.externalEvents?.clearUnavailable();
      if (visible) setRetained(copy ? route : undefined);
    }
  }, [visible, copy, route, lost, unavailable, resources, client]);
  useEffect(() => {
    if (!publicPage && path !== '/login' && (!copy || lost)) return connectExternalEvents(client, undefined, () => undefined);
  }, [client, copy, lost, path === '/login', Boolean(publicPage)]);
  if (publicPage) return publicPage;
  if (path === "/login") return null;
  if (path === oauthPaths.authorize || path === oauthPaths.device) {
    return (
      <LazyRouteSlot
        resetKey={route.href}
        fallback={<AccountSkeleton rows={3} />}
        errorTitle={localized("Не удалось загрузить форму подтверждения")}
        onBack={() => navigateExternal("/", true)}
        onRetry={LazyCliConsent.reset}
      >
        <LazyCliConsent.Component key={route.href} csrf={csrfToken} />
      </LazyRouteSlot>
    );
  }
  let account: ReactNode;
  if (settings) {
    const page = path === "/settings" ? "profile" : path === "/settings/devices" ? "tokens" : path.slice("/settings/".length);
    account = (
      <LazyRouteSlot
        resetKey={`settings:${page}`}
        fallback={<AccountSkeleton rows={3} />}
        errorTitle={localized("Не удалось загрузить настройки")}
        onBack={() => navigateExternal("/", true)}
        onRetry={LazyAccountSettings.reset}
      >
        <LazyAccountSettings.Component
          admin={admin}
          page={page}
          query={route.search}
          client={client}
          csrf={csrfToken}
          userId={user.id}
          busy={busy}
          passwordChanged={passwordChanged}
          onSignOut={signOut}
          onPasswordChanged={state => onSession(state, true)}
          onSessionEnded={() => {
            onSession(null);
            navigateExternal("/login", true);
          }}
        />
      </LazyRouteSlot>
    );
  }

  return <>
    {main && (!lost || visible) && <div className="external-canvas-surface" data-editor-screen={editorScreen(main.searchParams)} inert={!visible} aria-hidden={!visible || undefined}>
      <CanvasSurfaceContext value={surface}>
        {lost ? <ExternalHomeFrame admin={admin} /> : <LazyRouteSlot
          resetKey={copy ?? `system:${main.searchParams.get('systemId') ?? ''}`}
          fallback={copy ? <CanvasLoading onBack={() => navigateExternal('/')} /> : <ExternalHomeFrame admin={admin} />}
          errorTitle={localized("Не удалось загрузить рабочую область")}
          onRetry={LazyExternalHome.reset}
        >
          <LazyExternalHome.Component key={copy ?? `system:${main.searchParams.get('systemId') ?? ''}`} client={client} route={main} name={user.name} admin={admin} busy={busy} onSignOut={signOut} />
        </LazyRouteSlot>}
        <div ref={setPortal} />
      </CanvasSurfaceContext>
    </div>}
    {account}
    {admin && <UpdateNotice client={client} />}
  </>;
}
