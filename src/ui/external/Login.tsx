import { Input } from "@helpra/ui/primitives";
import { useRef, useState, type FormEvent } from "react";
import { Brand } from "../Brand.js";
import { Button } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { authFeedback, externalCopy } from "./copy.js";

export function Login({ onSignIn, demoEmail }: {
  onSignIn?(input: { email: string; password: string }): Promise<void>;
  demoEmail?: string;
}) {
  const { language } = useWorkbenchLanguage();
  const copy = externalCopy[language];
  const passwordField = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ cause: unknown } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !onSignIn) return;
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get("email") ?? "");
    const password = String(fields.get("password") ?? "");
    setBusy(true);
    setError(null);
    try { await onSignIn({ email, password }); }
    catch (cause) {
      setError({ cause });
      if (passwordField.current) passwordField.current.value = "";
    } finally { setBusy(false); }
  }

  return (
    <main className="external-auth-page">
      <div className="external-auth-shell">
        <Brand variant="home" />
        <form className="external-auth-card" method="post" noValidate onSubmit={event => void submit(event)}>
          <div className="external-auth-intro">
            <h1>{copy.heading}</h1>
            <p>{`${copy.workspace} · ${onSignIn ? location.hostname : "example.com"}`}</p>
          </div>
          <div className="external-auth-fields">
            <label>
              <span>Email</span>
              <Input containerClassName="design-inline-field" type="email" name="email" placeholder={demoEmail ?? "name@example.com"}
                autoComplete={onSignIn ? "username" : "off"} readOnly={!onSignIn} required />
            </label>
            <label>
              <span>{copy.password}</span>
              <Input containerClassName="design-inline-field" ref={passwordField} type="password" name="password" placeholder={copy.placeholder}
                autoComplete={onSignIn ? "current-password" : "off"} readOnly={!onSignIn} required />
            </label>
          </div>
          <Button size="md" type="submit" variant="primary" className="external-auth-submit" disabled={busy || !onSignIn}>
            {busy ? copy.signingIn : copy.signIn}
          </Button>
          {error && <p role="alert" className="external-auth-error">{authFeedback(error.cause, copy)}</p>}
        </form>
        <p className="external-auth-caption">{copy.invite}</p>
      </div>
    </main>
  );
}
