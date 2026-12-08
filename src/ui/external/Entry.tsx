import { browserUuid } from '../../shared/browser-uuid.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { externalLoginPath, externalReturnPath, type ExternalAuthState, type ExternalUser } from "../../contracts/external-auth.js";
import { Brand } from "../Brand.js";
import { Button } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { useStartupOpening, useStartupReady } from "../StartupSplash.js";
import { createRetryableLazy, LazyRouteSlot } from "../lazyViews.js";
import { localized } from "../localizedCopy.js";
import { ExternalAuthError, getExternalSession, signInExternal, signOutExternal } from "./api.js";
import { externalCopy } from "./copy.js";
import { AcceptInvite, VerifyEmail } from "./AcceptInvite.js";
import { Login } from "./Login.js";
import { navigateExternal, useEditorRoute } from "./navigation.js";
import { clearInactivePublicLinks, publicLinkRouteKey } from "./public-link-entry.js";
import { CanvasLoading } from "../CanvasLoading.js";
import { ReviewPanelContext, type ReviewPanelPreference } from "../approvals/reviewPanelView.js";
import { AccountSkeleton } from "./AccountControls.js";
import { useExternalSessionActivity } from './useExternalSessionActivity.js';

type SignedIn = { user: ExternalUser; csrfToken: string };
type EntryState = { status: "checking" | "unavailable" | "signedOut" } |
  { status: "signedIn"; session: SignedIn; generation: string; passwordChanged?: boolean };

const loadExternalSession = () => import("./Session.js");
const ExternalSession = createRetryableLazy(() => loadExternalSession().then(module => ({ default: module.ExternalSession })));

function preloadSession(home: boolean): void {
  void loadExternalSession().then(module => { if (home) module.prepareExternalHome(); }).catch(() => undefined);
}

function loginDestination(search: string): string | undefined {
  const destinations = new URLSearchParams(search).getAll("returnTo");
  if (!destinations.length) return;
  const safe = destinations.length === 1 ? externalReturnPath(destinations[0] ?? "") : undefined;
  if (!safe) throw new ExternalAuthError("invalid_return_path");
  return safe;
}

function finishLogin(returnTo: string | undefined) {
  const safePath = returnTo && externalReturnPath(returnTo);
  navigateExternal(safePath ? safePath + (safePath.includes("#") ? "" : location.hash) : "/", true);
}

function sessionState(session: ExternalAuthState): EntryState {
  return session.user ? { status: "signedIn", session: { user: session.user, csrfToken: session.csrfToken }, generation: browserUuid() } : { status: "signedOut" };
}

function sameSession(previous: SignedIn, current: ExternalAuthState): boolean {
  return current.user?.id === previous.user.id && current.user.name === previous.user.name &&
    current.user.globalRole === previous.user.globalRole && current.csrfToken === previous.csrfToken;
}

function BootShell({ canvas }: { canvas: boolean }) {
  const [startedAt] = useState(() => performance.now());
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (canvas) return;
    const timer = setTimeout(() => setVisible(true), 320);
    return () => clearTimeout(timer);
  }, [canvas]);
  if (canvas) return <CanvasLoading startedAt={startedAt} />;
  if (!visible) return null;
  return <div className="external-start-shell">
    <header className="external-session-header"><Brand compact /></header>
    <main className="external-session-main"><AccountSkeleton rows={3} startedAt={startedAt} /></main>
  </div>;
}

export function ExternalEntry() {
  const route = useEditorRoute();
  const { language } = useWorkbenchLanguage();
  const copy = externalCopy[language];
  const [state, setState] = useState<EntryState>({ status: "checking" });
  const [reviewPreference, setReviewPreference] = useState<ReviewPanelPreference>();
  const reviewPanel = useMemo(() => ({ preference: reviewPreference, onChange: setReviewPreference }), [reviewPreference]);
  const anonymousChallenge = useRef<string | undefined>(undefined);
  const isPublic = route.pathname === "/invite" || route.pathname === "/verify-email";
  const startup = useStartupOpening();
  useStartupReady(isPublic || state.status === "signedOut" || state.status === "unavailable");

  useLayoutEffect(() => clearInactivePublicLinks(route.pathname), [route.pathname]);

  useEffect(() => {
    if (route.pathname === "/") preloadSession(true);
  }, [route.pathname]);

  useEffect(() => {
    if (state.status !== "checking" || isPublic) return;
    const controller = new AbortController();
    void getExternalSession(controller.signal).then(session => {
      if (controller.signal.aborted) return;
      anonymousChallenge.current = session.user ? undefined : session.csrfToken;
      setState(sessionState(session));
    }, () => {
      if (!controller.signal.aborted) setState({ status: "unavailable" });
    });
    return () => controller.abort();
  }, [state.status, isPublic]);

  useLayoutEffect(() => {
    if (isPublic) return;
    if (state.status === "signedOut" && route.pathname !== "/login") {
      const target = route.pathname + route.search + route.hash;
      navigateExternal(target === "/" ? "/login" : externalLoginPath(target), true);
    } else if (state.status === "signedIn" && route.pathname === "/login") {
      const destinations = route.searchParams.getAll("returnTo");
      finishLogin(destinations.length === 1 ? destinations[0] : undefined);
    }
  }, [state.status, route, isPublic]);

  const onSession = useCallback((session: SignedIn | null, passwordChanged = false) => {
    anonymousChallenge.current = undefined;
    if (!session) setReviewPreference(undefined);
    setState(session ? { status: 'signedIn', session, generation: browserUuid(), passwordChanged } : { status: 'signedOut' });
  }, []);
  const csrfToken = state.status === "signedIn" ? state.session.csrfToken : undefined;
  useExternalSessionActivity(csrfToken, state.status === 'signedIn' ? state.generation : undefined, current => {
    if (state.status !== 'signedIn') return;
    if (current && sameSession(state.session, current)) return;
    if (current?.user) {
      if (current.csrfToken === csrfToken && current.user.id === state.session.user.id && current.user.globalRole === state.session.user.globalRole) {
        setState({ ...state, session: { user: current.user, csrfToken: current.csrfToken } });
      } else onSession({ user: current.user, csrfToken: current.csrfToken });
    } else {
      onSession(null);
      anonymousChallenge.current = current?.csrfToken;
    }
  });
  const signOut = useCallback(async () => {
    if (!csrfToken) return;
    await signOutExternal(csrfToken);
    onSession(null);
    navigateExternal("/login", true);
  }, [csrfToken, onSession]);

  async function signIn(input: { email: string; password: string }) {
    try {
      const returnTo = loginDestination(location.search);
      preloadSession(!returnTo || returnTo.split(/[?#]/, 1)[0] === "/");
      const csrf = anonymousChallenge.current;
      anonymousChallenge.current = undefined;
      const challenge = csrf ? { user: null, csrfToken: csrf } : await getExternalSession();
      if (challenge.user) {
        onSession({ user: challenge.user, csrfToken: challenge.csrfToken });
        finishLogin(returnTo);
        return;
      }
      const session = await signInExternal({ ...input, returnTo }, challenge.csrfToken);
      if (!session.user) throw new ExternalAuthError("unauthorized");
      onSession({ user: session.user, csrfToken: session.csrfToken });
      finishLogin(session.returnTo);
    } catch (error) {
      if (error instanceof ExternalAuthError && error.code === "invalid_return_path") navigateExternal("/login", true);
      throw error;
    }
  }

  const publicPage = route.pathname === "/invite" ? <AcceptInvite key={publicLinkRouteKey(route)} route={route} onSession={onSession} />
    : route.pathname === "/verify-email" ? <VerifyEmail key={publicLinkRouteKey(route)} route={route} onSession={onSession} /> : null;
  if (state.status === "signedIn") {
    const { session } = state;
    return <ReviewPanelContext value={reviewPanel}>
      <LazyRouteSlot resetKey={state.generation} fallback={startup ? null : <BootShell canvas={route.searchParams.has("workingCopyId")} />}
        errorTitle={localized("Не удалось загрузить рабочую область")} onRetry={ExternalSession.reset}>
        <ExternalSession.Component key={state.generation} {...session} route={route} publicPage={publicPage} passwordChanged={state.passwordChanged}
          onSession={onSession} onSignOut={signOut} />
      </LazyRouteSlot>
    </ReviewPanelContext>;
  }
  if (publicPage) return publicPage;
  if (state.status === "signedOut") return <Login onSignIn={signIn} />;
  if (startup && state.status === "checking") return null;
  return <main className="external-auth-page">
    <div className="external-auth-shell">
      <Brand variant="home" />
      <div className="external-auth-card">
        <p role="alert">{copy.error}</p>
        <Button disabled={state.status === "checking"} onClick={() => setState({ status: "checking" })}>{copy.retry}</Button>
      </div>
    </div>
  </main>;
}
