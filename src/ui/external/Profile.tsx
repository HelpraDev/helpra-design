import { Input } from "@helpra/ui/primitives";
import { useState, type FormEvent } from "react";
import { z } from "zod";
import { challengeSchema, oldCodeResultSchema, profileSchema, type ProfileDetails } from "../../contracts/external-account.js";
import { Button } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountDialog, AccountError, AccountField, AccountLoader, Avatar } from "./AccountControls.js";
import { AccountHeading } from "./AccountShell.js";
import { accountRequest, emailChangeApi, profileApi, rotatedSessionSchema, useAccountRequest, versionHeaders } from "./account-api.js";
import { useAccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { ExternalAuthError } from "./api.js";
import { publicSandbox } from "../publicSandbox.js";

type Session = z.infer<typeof rotatedSessionSchema>;

function ChangePassword({ csrf, profile, onClose, onSaved }: {
  csrf: string; profile: ProfileDetails; onClose: () => void; onSaved: (session: Session) => void;
}) {
  const text = useAccountText();
  const [mismatch, setMismatch] = useState(false);
  async function save(fields: FormData) {
    const password = fields.get("password");
    const differs = password !== fields.get("confirm");
    setMismatch(differs);
    if (differs) return;
    const session = await accountRequest(profileApi + "/password", rotatedSessionSchema, { csrf, method: "POST",
      headers: versionHeaders(profile.version), body: { currentPassword: fields.get("current"), password } });
    onSaved(session);
  }
  return <AccountDialog className="account-profile-dialog account-password-dialog" title={text("changePassword")} actionLabel={text("changePassword")} onClose={onClose} onSubmit={save}>
    <AccountField label={text("currentPassword")}><Input containerClassName="design-inline-field" type="password" name="current" autoComplete="current-password" required data-dialog-autofocus="" /></AccountField>
    <AccountField label={text("newPassword")} note={text("passwordMinimum")}>
      <Input containerClassName="design-inline-field" type="password" name="password" autoComplete="new-password" minLength={12} required /></AccountField>
    <AccountField label={text("repeatPassword")}><Input containerClassName="design-inline-field" type="password" name="confirm" autoComplete="new-password" minLength={12} required /></AccountField>
    {mismatch && <p className="account-error" role="alert">{text("passwordsDiffer")}</p>}
  </AccountDialog>;
}

function ChangeEmail({ csrf, profile, onClose }: { csrf: string; profile: ProfileDetails; onClose: () => void }) {
  const text = useAccountText();
  const [challenge, setChallenge] = useState<z.infer<typeof challengeSchema>>();
  const [remaining, setRemaining] = useState<number>();
  const [sent, setSent] = useState(false);

  async function submit(fields: FormData) {
    if (!profile.mailEnabled || sent) { onClose(); return; }
    if (!challenge) {
      const next = await accountRequest(emailChangeApi, challengeSchema, { csrf, method: "POST", headers: versionHeaders(profile.version),
        body: { email: fields.get("email"), currentPassword: fields.get("password") } });
      setChallenge(next);
      setRemaining(undefined);
      return;
    }
    try {
      const result = await accountRequest(emailChangeApi + "/verify-old", oldCodeResultSchema, {
        csrf, method: "POST", headers: versionHeaders(challenge.version), body: { challengeId: challenge.challengeId, code: fields.get("code") },
      });
      if (result.status === "verified") setSent(true);
      else {
        setRemaining(result.remaining);
        setChallenge(result.remaining > 0 ? { ...challenge, version: result.version } : undefined);
      }
    } catch (error) {
      if (error instanceof ExternalAuthError && error.code === "invalid_email_challenge") setChallenge(undefined);
      throw error;
    }
  }

  const step = !profile.mailEnabled || sent ? "close" : challenge ? "sendEmailLink" : "requestCode";
  return <AccountDialog className="account-profile-dialog account-email-dialog" title={text("emailChangeTitle")} actionLabel={text(step)} onClose={onClose} onSubmit={submit}>
    {!profile.mailEnabled ? <p className="account-muted">{text("mailOff")}</p>
      : sent ? <p className="account-muted" role="status">{text("emailLinkSent")}</p>
        : <>
          <p className="account-muted">{text("emailChangeHelp")}</p>
          <AccountField label={text("oldEmail")}><Input containerClassName="design-inline-field" value={profile.email} readOnly data-private="" /></AccountField>
          {challenge ? <AccountField label={text("oldCode")} note={text("oldCodeSent")}>
            <Input containerClassName="design-inline-field" key={challenge.version} name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}"
              placeholder={text("sixDigits")} maxLength={6} required autoFocus data-private="" />
          </AccountField> : <>
            <AccountField label={text("newEmail")}><Input containerClassName="design-inline-field" name="email" type="text" inputMode="email" autoComplete="email"
              required data-dialog-autofocus="" data-private="" /></AccountField>
            <AccountField label={text("currentPassword")}><Input containerClassName="design-inline-field" name="password" type="password" autoComplete="current-password" required /></AccountField>
          </>}
          {remaining !== undefined && <p role="alert" className="account-error">
            {remaining === 0 ? text("challengeExpired") : `${text("codeIncorrect")} · ${remaining}`}
          </p>}
        </>}
  </AccountDialog>;
}

function ProfileFields({ profile, pending, saveName, onEmail }: {
  profile: ProfileDetails; pending?: boolean; saveName(name: string): Promise<void>; onEmail: () => void;
}) {
  const text = useAccountText();
  const [name, setName] = useState(profile.name);
  const action = useAccountAction("toast");
  const modified = name.trim() && name.trim() !== profile.name;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (modified && !pending) void action.run(() => saveName(name.trim()));
  }

  return <div className="account-profile-identity">
    <Avatar large name={profile.name} />
    <div className="account-profile-fields">
      <form className="account-field" onSubmit={submit}>
        <label htmlFor="account-profile-name">{text("name")}</label>
        <div className="account-profile-row">
          <Input containerClassName="design-inline-field" id="account-profile-name" value={name} maxLength={128} autoComplete="name" data-private="" readOnly={pending}
            onChange={event => setName(event.currentTarget.value)} required />
          <Button type="submit" variant={modified ? "primary" : "default"} disabled={!modified || pending || action.busy}>{text("save")}</Button>
        </div>
        <AccountError failure={action.failure} />
      </form>
      <div className="account-field">
        <label htmlFor="account-profile-email">Email</label>
        <div className="account-profile-row">
          <Input containerClassName="design-inline-field" id="account-profile-email" type="email" value={profile.email} readOnly
            aria-describedby={publicSandbox ? undefined : "account-email-note"} data-private="" />
          {!publicSandbox && <Button onClick={onEmail}>{text("changeEmail")}</Button>}
        </div>
        {!publicSandbox && <small id="account-email-note">{text("emailNote")}</small>}
      </div>
    </div>
  </div>;
}

export function Profile({ csrf, onSession, passwordChanged }: { csrf: string; onSession: (state: Session) => void; passwordChanged?: boolean }) {
  const text = useAccountText();
  const request = useAccountRequest();
  const { language } = useWorkbenchLanguage();
  const [refresh, setRefresh] = useState(0);
  const [modal, setModal] = useState<"password" | "email">();
  const [notice, setNotice] = useState<"saved" | "changedPassword" | undefined>(passwordChanged ? 'changedPassword' : undefined);
  const state = useAccountResource(profileApi, profileSchema, refresh);
  const profile = state.data;
  const isAdmin = profile?.globalRole === "Admin";
  const created = profile && new Intl.DateTimeFormat(language, { day: "numeric", month: "long", year: "numeric" }).format(new Date(profile.createdAt));

  async function saveName(name: string, current: ProfileDetails) {
    setNotice(undefined);
    try {
      await state.mutate(value => value && { ...value, name },
        () => request(profileApi, profileSchema, { csrf, method: "PATCH", headers: versionHeaders(current.version), body: { name } }),
        (_, result) => result);
      setNotice("saved");
    } catch (error) { void state.refresh(true); throw error; }
  }

  return <>
    <AccountHeading title={text("profile")} action={!publicSandbox && <Button disabled={!profile || state.pending} onClick={() => setModal("password")}>{text("changePassword")}</Button>} />
    {profile ? <>
      <ProfileFields key={profile.version} profile={profile} pending={state.pending} saveName={name => saveName(name, profile)}
        onEmail={() => setModal("email")} />
      <section className="account-profile-info">
        <h2>{text("information")}</h2>
        <dl>
          <div><dt>{text("role")}</dt><dd>{text(isAdmin ? "admin" : "member")}</dd></div>
          <div><dt>{text("registered")}</dt><dd><time dateTime={profile.createdAt}>{created}</time></dd></div>
        </dl>
        <p className="account-muted">{text(isAdmin ? "adminAccess" : "assignedOnly")}.</p>
        {notice && <p role="status">{text(notice)}</p>}
      </section>
      {!publicSandbox && modal === "password" && <ChangePassword csrf={csrf} profile={profile} onClose={() => setModal(undefined)}
        onSaved={session => { onSession(session); setModal(undefined); setNotice("changedPassword"); setRefresh(previous => previous + 1); }} />}
      {!publicSandbox && modal === "email" && <ChangeEmail csrf={csrf} profile={profile} onClose={() => setModal(undefined)} />}
    </> : <AccountLoader failure={state?.failure} />}
  </>;
}
