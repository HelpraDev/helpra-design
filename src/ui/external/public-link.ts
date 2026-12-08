import { useLayoutEffect, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { publicAccountRequest } from "./account-api.js";
import { ExternalAuthError } from "./api.js";
import { watchEditorRoute } from "./navigation.js";
import {
  capturePublicLinkEntry, clearPublicLinkEntry, ownsPublicLinkEntry, readPublicLinkEntry, savedPublicLinkEntry,
} from "./public-link-entry.js";

type Failure = { error: unknown };
type LinkActivity = { controller: AbortController; submitting: boolean };

export function terminalPublicLink(error: unknown): boolean {
  return error instanceof ExternalAuthError && (error.status ?? 400) < 500 &&
    (error.code === "invalid_invitation" || error.code === "invalid_email_link");
}

function publicLinkFailure(error: unknown): Failure {
  const serverUnavailable = error instanceof ExternalAuthError && (error.status ?? 0) >= 500;
  return { error: serverUnavailable || error instanceof TypeError ? new ExternalAuthError("public_link_unavailable") : error };
}

export function usePublicLink<T>(route: URL, path: string, schema: z.ZodType<T>, invalidCode: string) {
  const [link] = useState(() => readPublicLinkEntry(route));
  const activity = useRef<LinkActivity | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [closed, setClosed] = useState(false);
  const [data, setData] = useState<T>();
  const [failure, setFailure] = useState<Failure>();
  const [submitFailure, setSubmitFailure] = useState<Failure>();
  const [submitting, setSubmitting] = useState(false);

  useLayoutEffect(() => {
    capturePublicLinkEntry(route, link);
    if (!link) return;
    if (!ownsPublicLinkEntry(route, link)) {
      setClosed(true);
      return;
    }

    const activate = () => { activity.current = { controller: new AbortController(), submitting: false }; };
    const abort = () => activity.current?.controller.abort();
    const leave = () => { if (!ownsPublicLinkEntry(route, link)) abort(); };
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted || !ownsPublicLinkEntry(route, link)) return;
      if (!savedPublicLinkEntry(route, link)) {
        setClosed(true);
        return;
      }
      activate();
      setData(undefined);
      setFailure(undefined);
      setSubmitFailure(undefined);
      setSubmitting(false);
      setAttempt(value => value + 1);
    };

    activate();
    const unsubscribe = watchEditorRoute(next => { if (next !== route) abort(); });
    window.addEventListener("popstate", leave);
    window.addEventListener("hashchange", leave);
    window.addEventListener("pagehide", abort);
    window.addEventListener("pageshow", restore);
    return () => {
      abort();
      unsubscribe();
      window.removeEventListener("popstate", leave);
      window.removeEventListener("hashchange", leave);
      window.removeEventListener("pagehide", abort);
      window.removeEventListener("pageshow", restore);
    };
  }, [route, link]);

  useEffect(() => {
    const current = activity.current;
    if (closed || !link || !current || current.controller.signal.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, current.controller.signal]);
    const isCurrent = () => !signal.aborted && activity.current === current && ownsPublicLinkEntry(route, link);
    void publicAccountRequest(path, schema, { secret: link.secret }, signal).then(
      result => { if (isCurrent()) setData(result); },
      error => {
        if (!isCurrent()) return;
        if (terminalPublicLink(error)) {
          clearPublicLinkEntry(route, link);
          setClosed(true);
        }
        setFailure(publicLinkFailure(error));
      },
    );
    return () => controller.abort();
  }, [route, link, closed, path, schema, attempt]);

  async function complete<R>(submit: (secret: string, signal: AbortSignal) => Promise<R>, done: (result: R) => void) {
    const current = activity.current;
    if (closed || !link || !current || current.submitting) return;
    const signal = current.controller.signal;
    const isCurrent = () => !signal.aborted && activity.current === current && ownsPublicLinkEntry(route, link);
    if (!isCurrent()) return;
    current.submitting = true;
    setSubmitting(true);
    setSubmitFailure(undefined);
    try {
      const result = await submit(link.secret, signal);
      if (!isCurrent()) return;
      clearPublicLinkEntry(route, link);
      setSubmitting(false);
      setClosed(true);
      done(result);
    } catch (error) {
      if (!isCurrent()) return;
      if (terminalPublicLink(error)) {
        clearPublicLinkEntry(route, link);
        setFailure(publicLinkFailure(error));
        setClosed(true);
      } else setSubmitFailure(publicLinkFailure(error));
    } finally {
      current.submitting = false;
      if (isCurrent()) setSubmitting(false);
    }
  }

  return { data: closed ? undefined : data, complete, submitting, submitFailure,
    failure: failure ?? (!link || closed ? { error: new ExternalAuthError(invalidCode) } : undefined),
    retry: () => { setFailure(undefined); setAttempt(value => value + 1); } };
}
