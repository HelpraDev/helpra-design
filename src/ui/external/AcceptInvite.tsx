import { Input } from "@helpra/ui/primitives";
import { useState, type FormEvent, type ReactNode } from "react";
import { emailVerificationSchema, inviteDetailsSchema } from "../../contracts/external-account.js";
import { Brand } from "../Brand.js";
import { Button } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountError, AccountLoader } from "./AccountControls.js";
import { invitesApi, publicAccountRequest, rotatedSessionSchema, emailChangeApi } from "./account-api.js";
import { useAccountText } from "./account-copy.js";
import { terminalPublicLink, usePublicLink } from "./public-link.js";
import { navigateExternal } from "./navigation.js";
import type { z } from "zod";

type OnSession = (session: z.infer<typeof rotatedSessionSchema>) => void;
type PublicLinkProps = { route: URL; onSession: OnSession };

function navigateAfterPublicLink(path: "/" | "/settings/profile"): void {
  try { navigateExternal(path, true); }
  catch { location.replace(path); }
}

function LinkFrame({ children, caption }: { children: ReactNode; caption?: string }) {
  return <main className="external-auth-page account-link-page">
    <div className="external-auth-shell">
      <Brand variant="home" />
      {children}
      {caption && <p className="external-auth-caption account-auth-caption">{caption}</p>}
    </div>
  </main>;
}

function LinkStatus({ heading, failure, retry }: { heading: string; failure?: { error: unknown }; retry: () => void }) {
  const text = useAccountText();
  const invalid = terminalPublicLink(failure?.error);
  return <div className="external-auth-card">
    <h1>{heading}</h1>
    <AccountLoader failure={failure} />
    {failure && (invalid ? <a className="button default" href="/login">{text("signIn")}</a>
      : <Button onClick={retry}>{text("retryPublicLink")}</Button>)}
  </div>;
}

export function AcceptInvite({ route, onSession }: PublicLinkProps) {
  const { language } = useWorkbenchLanguage();
  const text = useAccountText();
  const invite = usePublicLink(route, invitesApi + "/inspect", inviteDetailsSchema, "invalid_invitation");
  const [mismatch, setMismatch] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const password = String(fields.get("password") ?? "");
    const differs = password !== fields.get("confirm");
    setMismatch(differs);
    if (differs) return;
    void invite.complete((secret, signal) => publicAccountRequest(invitesApi + "/accept", rotatedSessionSchema, {
      secret, name: fields.get("name"), email: fields.get("email"), password,
    }, signal), session => {
      onSession(session);
      navigateAfterPublicLink("/");
    });
  }

  return <LinkFrame caption={invite.data ? text("invitationCaption") : undefined}>
    {invite.data ? (
      <form className="external-auth-card" method="post" noValidate onSubmit={submit}>
        <div className="external-auth-intro">
          <h1>{text("join")}</h1>
          <div className="account-invite-identity">
            <p data-private="">{language === "ru" ? `Вас пригласил ${invite.data.inviter}` : `You were invited by ${invite.data.inviter}`}</p>
            <p className="account-muted">{`Helpra Design · ${location.hostname}`}</p>
          </div>
        </div>
        <div className="external-auth-fields">
          <label><span>Email</span><Input containerClassName="design-inline-field" type="email" name="email" readOnly={invite.data.email !== null}
            defaultValue={invite.data.email ?? ""} autoComplete="email" maxLength={512} required data-private="" />
            {invite.data.email && <small>{text("invitationEmail")}</small>}</label>
          <label><span>{text("yourName")}</span><Input containerClassName="design-inline-field" name="name" autoComplete="name" maxLength={128} required data-private="" /></label>
          <label><span>{text("password")}</span><Input containerClassName="design-inline-field" name="password" type="password" autoComplete="new-password" placeholder={text("choosePassword")} required /></label>
          <label><span>{text("repeatPassword")}</span><Input containerClassName="design-inline-field" name="confirm" type="password" autoComplete="new-password" placeholder={text("repeatPasswordHint")} required /></label>
        </div>
        <Button size="md" variant="primary" className="external-auth-submit" type="submit" disabled={invite.submitting}>{text("createAccount")}</Button>
        {mismatch && <p className="account-error" role="alert">{text("passwordsDiffer")}</p>}
        <AccountError failure={invite.submitFailure} />
      </form>
    ) : <LinkStatus heading={text("join")} failure={invite.failure} retry={invite.retry} />}
  </LinkFrame>;
}

export function VerifyEmail({ route, onSession }: PublicLinkProps) {
  const text = useAccountText();
  const flow = usePublicLink(route, emailChangeApi + "/inspect-new", emailVerificationSchema, "invalid_email_link");
  const [done, setDone] = useState(false);
  const [mismatch, setMismatch] = useState(false);
  const recovery = flow.data === "recovery";
  const title = text(recovery ? "recovery" : "verifyEmail");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!flow.data) return;
    const fields = new FormData(event.currentTarget);
    const password = recovery ? String(fields.get("password") ?? "") : undefined;
    const differs = recovery && password !== fields.get("confirm");
    setMismatch(differs);
    if (differs) return;
    void flow.complete((secret, signal) => publicAccountRequest(emailChangeApi + "/confirm-new",
      rotatedSessionSchema.nullable(), { secret, password }, signal), session => {
      if (session) {
        onSession(session);
        navigateAfterPublicLink(recovery ? "/" : "/settings/profile");
      } else setDone(true);
    });
  }
  return <LinkFrame>{done ? <div className="external-auth-card">
    <h1>{text("verifyEmail")}</h1><p role="status">{text("emailChanged")}</p>
    <a className="button primary" href="/login">{text("signIn")}</a>
  </div> : flow.data ? (
    <form className="external-auth-card" method="post" noValidate onSubmit={submit}>
      <h1>{title}</h1>
      {recovery && <>
        <p className="account-muted">{text("recoveryPassword")}</p>
        <div className="external-auth-fields">
          <label><span>{text("newPassword")}</span><Input containerClassName="design-inline-field" name="password" type="password" autoComplete="new-password" required /></label>
          <label><span>{text("repeatPassword")}</span><Input containerClassName="design-inline-field" name="confirm" type="password" autoComplete="new-password" required /></label>
        </div>
      </>}
      <Button size="md" variant="primary" className="external-auth-submit" type="submit" disabled={flow.submitting}>{text("confirm")}</Button>
      {mismatch && <p className="account-error" role="alert">{text("passwordsDiffer")}</p>}
      <AccountError failure={flow.submitFailure} />
    </form>
  ) : <LinkStatus heading={title} failure={flow.failure} retry={flow.retry} />}</LinkFrame>;
}
