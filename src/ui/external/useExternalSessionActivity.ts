import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { ExternalAuthState } from '../../contracts/external-auth.js';
import { getExternalSession, recordExternalActivity } from './api.js';
import { bindExternalRequests, ExternalRequestScope } from './session-transport.js';

const activityIntervalMs = 60_000;
const interactionEvents = ['pointerdown', 'pointerup', 'keydown', 'wheel', 'input'] as const;

export function useExternalSessionActivity(csrf: string | undefined, generation: string | undefined,
  apply: (state: ExternalAuthState | null) => void): void {
  const onSession = useRef(apply);
  onSession.current = apply;
  const scope = useMemo(() => {
    if (!csrf) return;
    let refresh: Promise<void> | undefined;
    const current = new ExternalRequestScope(csrf, problem => {
      if (problem === 'expired') { onSession.current(null); return; }
      if (refresh) return;
      const signal = current.signal();
      refresh = getExternalSession(signal).then(session => {
        if (signal.aborted) return;
        if (session.user) current.confirm(session.csrfToken);
        onSession.current(session);
      }, () => {
        // Protected requests remain fenced during a temporary connection loss.
      }).finally(() => { refresh = undefined; });
    });
    return current;
  }, [csrf, generation]);

  useLayoutEffect(() => scope && bindExternalRequests(scope), [scope]);

  useEffect(() => {
    if (!scope) return;
    let lastActivity = performance.now();
    let lastFocus = performance.now();
    function wroteInput(event: Event) {
      if (!scope || !event.isTrusted || document.hidden || performance.now() - lastActivity < activityIntervalMs) return;
      lastActivity = performance.now();
      void recordExternalActivity(scope.csrf).catch(() => undefined);
    }
    function reconcile() {
      if (document.hidden || performance.now() - lastFocus < 1000) return;
      lastFocus = performance.now();
      scope?.problem('changed');
    }
    for (const type of interactionEvents) window.addEventListener(type, wroteInput, { capture: true, passive: true });
    window.addEventListener('focus', reconcile);
    document.addEventListener('visibilitychange', reconcile);
    return () => {
      for (const type of interactionEvents) window.removeEventListener(type, wroteInput, true);
      window.removeEventListener('focus', reconcile);
      document.removeEventListener('visibilitychange', reconcile);
    };
  }, [scope]);
}
