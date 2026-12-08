import { Input } from "@helpra/ui/primitives";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import {
  invitationIssuedSchema, invitationPageSchema, invitationRotationRequired, inviteCreateInputSchema, projectPageSize,
  type ExternalRole, type Invitation,
} from "../../contracts/external-account.js";
import { Badge, Button } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountDialog, AccountError, AccountField, AccountIconButton, AccountLoader, AccountPager, AccountSelectField, RoleSelect } from "./AccountControls.js";
import { adminApi, copyOneTimeLink, useAccountRequest, versionHeaders } from "./account-api.js";
import { accountError, deliveryText, roleName, useAccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { ExternalAuthError } from "./api.js";

const invitationsPath = adminApi + "/invitations";
const inviteResult = z.null();
type InviteDraft = z.infer<typeof inviteCreateInputSchema>;
type IssuedInvitation = z.infer<typeof invitationIssuedSchema>;
type LocalLink = { url: string; linkVersion: number };
type InvitationConfirmation = { invite: Invitation; operation: "revoke" | "rotate" | "rotateAndSend" };

export function LinkResult({ url, email, note, validateCopy }: {
  url: string; email?: string | null; note?: string; validateCopy?: () => Promise<boolean>;
}) {
  const text = useAccountText();
  const [message, setMessage] = useState("");
  const copying = useAccountAction();
  async function copy() {
    if (validateCopy && !await validateCopy()) return;
    try { await copyOneTimeLink(url); setMessage(text("copied")); }
    catch { setMessage(text("copyManual")); }
  }
  return <div className="account-link-result">
    <div className="account-link-controls">
      {email && <Input containerClassName="design-inline-field" aria-label="Email" className="account-link-email" value={email} readOnly data-private="" />}
      <Input containerClassName="design-inline-field" aria-label={text("copyOnce")} value={url} readOnly onFocus={event => event.currentTarget.select()} data-private="" />
      <AccountIconButton icon="copy" label={text("copy")} disabled={copying.busy} onClick={() => void copying.run(copy)} />
    </div>
    {note && <small>{note}</small>}
    {message && <p role="status" className="account-muted">{message}</p>}
    <AccountError failure={copying.failure} />
  </div>;
}

function InvitationForm({ roles, submitting, failure, onSubmit, onClose }: {
  roles: ExternalRole[]; submitting: boolean; failure?: { error: unknown };
  onSubmit(value: InviteDraft): void; onClose: () => void;
}) {
  const text = useAccountText();
  const [globalRole, setGlobalRole] = useState("Member");
  const [role, setRole] = useState(roles.find(item => item.roleId === "designer")?.roleId ?? roles[0]?.roleId ?? "");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || globalRole === "Member" && !role) return;
    const email = String(new FormData(event.currentTarget).get("email") ?? "").trim() || null;
    const draft: InviteDraft = globalRole === "Admin" ? { email, globalRole, defaultRole: null } : { email, globalRole: "Member", defaultRole: role };
    onSubmit(draft);
  }

  return <form className="account-invite-form" noValidate onSubmit={submit}>
    <div className="account-section-heading">
      <h2>{text("inviteCreate")}</h2><div className="account-row-actions">
        <Button variant="primary" type="submit" disabled={submitting || globalRole === "Member" && !role}>{text("add")}</Button>
        <AccountIconButton label={text("close")} icon="close" onClick={onClose} disabled={submitting} />
      </div>
    </div>
    <div className="account-invite-fields">
      <AccountField label={text("optionalEmail")}><Input containerClassName="design-inline-field" name="email" type="email" maxLength={512} autoFocus /></AccountField>
      <AccountSelectField label={text("platformRole")} value={globalRole} onChange={setGlobalRole}
        options={[{ value: "Member", label: text("member") }, { value: "Admin", label: text("admin") }]} />
      {globalRole === "Member" ? <div className="account-field"><span>{text("defaultRole")}</span>
        <RoleSelect roles={roles} label={text("defaultRole")} value={role} onChange={setRole} flat={false} />
      </div> : <p className="account-muted">{text("adminAccess")}</p>}
    </div>
    <AccountError failure={failure} />
  </form>;
}

export function InvitationList({ roles, csrf, creating, setCreating }: {
  roles: ExternalRole[]; csrf: string; creating: boolean; setCreating: (value: boolean) => void;
}) {
  const text = useAccountText();
  const request = useAccountRequest();
  const { language } = useWorkbenchLanguage();
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [links, setLinks] = useState(() => new Map<string, LocalLink>());
  const [resultId, setResultId] = useState<string>();
  const [status, setStatus] = useState("");
  const [pendingInvite, setPendingInvite] = useState<InviteDraft>();
  const [confirm, setConfirm] = useState<InvitationConfirmation>();
  const confirmationGeneration = useRef(0);
  const creation = useAccountAction("toast");
  const delivery = useAccountAction();
  const listPath = invitationsPath + "?offset=" + offset;
  const state = useAccountResource(listPath, invitationPageSchema, refresh);
  const shownInvite = state.data?.items.find(item => item.id === resultId);
  const shownLink = shownInvite && availableLink(shownInvite);
  const polling = Boolean(shownLink || state.data?.items.some(invite => invite.delivery === "queued" || invite.delivery === "retrying"));
  useEffect(() => {
    if (!polling) return;
    const timer = setTimeout(() => setRefresh(value => value + 1), 2000);
    return () => clearTimeout(timer);
  }, [polling, state.data]);

  function issued({ invitation, url }: IssuedInvitation, operation: "create" | "rotate") {
    const { id, linkVersion } = invitation;
    const added = operation === "create";
    setLinks(previous => new Map(previous).set(id, { url, linkVersion }));
    setResultId(id);
    setCreating(false);
    if (!added || offset === 0) state.update(current => {
      if (!current) return current;
      const existing = current.items.find(item => item.id === id);
      if (existing) {
        if (existing.version > invitation.version) return current;
        return { ...current, items: current.items.map(item => item.id === id ? invitation : item) };
      }
      if (!added) return current;
      return { ...current, items: [invitation, ...current.items].slice(0, projectPageSize), total: current.total + 1 };
    });
    if (added) setOffset(0);
    setRefresh(value => value + 1);
  }

  async function create(draft: InviteDraft) {
    setPendingInvite(draft);
    try {
      const value: IssuedInvitation = await request(invitationsPath, invitationIssuedSchema, { method: "POST", csrf, body: draft });
      issued(value, "create");
    } finally { setPendingInvite(undefined); }
  }

  function availableLink(invite: Invitation) {
    const link = links.get(invite.id);
    return link?.linkVersion === invite.linkVersion ? link : undefined;
  }

  function showConfirmation(value?: InvitationConfirmation) {
    confirmationGeneration.current++;
    setConfirm(value);
  }

  async function validateCopy(id: string, link: LocalLink) {
    const current = await request(listPath, invitationPageSchema);
    const invite = current.items.find(item => item.id === id);
    if (invite?.linkVersion === link.linkVersion) return true;
    if (invite) setLinks(previous => {
      if (previous.get(id) !== link) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
    else setResultId(previous => previous === id ? undefined : previous);
    setStatus(text("conflict"));
    setRefresh(value => value + 1);
    return false;
  }

  async function copy(invite: Invitation) {
    setStatus("");
    const link = availableLink(invite);
    if (!link) {
      showConfirmation({ invite, operation: "rotate" });
      return;
    }
    if (!await validateCopy(invite.id, link)) return;
    try { await copyOneTimeLink(link.url); setStatus(text("copied")); }
    catch { setResultId(invite.id); }
  }

  function retryMail(invite: Invitation) {
    setStatus("");
    void delivery.run(async () => {
      const generation = confirmationGeneration.current;
      const currentLink = availableLink(invite);
      try {
        await request(invitationsPath + "/" + invite.id + "/retry", inviteResult, {
          csrf, method: "POST", headers: versionHeaders(invite.version),
          body: currentLink ? { secret: new URL(currentLink.url).hash.slice(1) } : {},
        });
      } catch (error) {
        if (error instanceof ExternalAuthError && error.code === invitationRotationRequired) {
          if (!confirm && confirmationGeneration.current === generation) showConfirmation({ invite, operation: "rotateAndSend" });
          return;
        }
        setRefresh(value => value + 1);
        throw error;
      }
      const version = invite.version + 1;
      state.update(current => current && { ...current, items: current.items.map(item =>
        item.id === invite.id && item.version === invite.version ? { ...item, version, delivery: "queued", deliveryError: undefined } : item) });
      setStatus(text("retryInviteQueued"));
      setRefresh(value => value + 1);
    });
  }

  async function act(pending: InvitationConfirmation) {
    const { invite, operation } = pending;
    const headers = versionHeaders(invite.version);
    const path = invitationsPath + "/" + invite.id;
    if (operation !== "revoke") {
      issued(await request(path + "/rotate", invitationIssuedSchema, {
        csrf, method: "POST", headers, body: operation === "rotateAndSend" ? { mailRequired: true } : {},
      }), "rotate");
    } else {
      await request(path, inviteResult, { csrf, method: "DELETE", headers, body: {} });
      if (resultId === invite.id) setResultId(undefined);
      setLinks(previous => { const next = new Map(previous); next.delete(invite.id); return next; });
      setOffset(0);
      setRefresh(value => value + 1);
    }
    showConfirmation();
  }

  return <>
    {(creating || shownLink) && <section className="account-invite-panel">
      {creating ? <InvitationForm roles={roles} submitting={creation.busy} failure={creation.failure}
        onSubmit={draft => void creation.run(() => create(draft))} onClose={() => setCreating(false)} />
        : shownInvite && shownLink && <>
          <div className="account-section-heading"><h2>{text("inviteReady")}</h2>
            <AccountIconButton icon="close" label={text("close")} onClick={() => setResultId(undefined)} /></div>
          <LinkResult key={`${shownInvite.id}:${shownLink.linkVersion}`} url={shownLink.url} email={shownInvite.email} note={deliveryText(shownInvite, text)}
            validateCopy={() => validateCopy(shownInvite.id, shownLink)} />
        </>}
    </section>}
    <section className="account-invitations">
      <h2>{text("inviteActive")} {state?.data && <Badge>{state.data.total + (pendingInvite ? 1 : 0)}</Badge>}</h2>
      {pendingInvite && <div className="account-list-row account-invite-row" role="status">
        <div className="account-row-identity">
          <strong data-private={pendingInvite.email ? "" : undefined}>{pendingInvite.email ?? text("inviteByLink")}</strong>
          <small>{text("inviteCreating")}</small>
        </div>
      </div>}
      {state?.data ? <>
        {state.data.items.length === 0 && !pendingInvite && <p className="account-muted">{text("inviteEmpty")}</p>}
        <div className="account-list">{state.data.items.map(invite => {
          const role = roles.find(definition => definition.roleId === invite.defaultRole);
          return <div key={invite.id} className="account-list-row account-invite-row">
            <div className="account-row-identity">
              <strong data-private={invite.email ? "" : undefined}>{invite.email ?? text("inviteByLink")}</strong>
              <small>{[text(invite.globalRole === "Admin" ? "admin" : "member"), role && roleName(role, language), deliveryText(invite, text)]
                .filter(Boolean).join(" · ")}</small>
            </div>
            <div className="account-row-actions">
              {state.data?.mailEnabled && invite.email && invite.delivery !== "queued" && invite.delivery !== "retrying" &&
                <AccountIconButton icon="refresh" label={text("retryInviteMail")}
                disabled={delivery.busy} onClick={() => retryMail(invite)} />}
              <AccountIconButton icon="copy" label={text("copy")} onClick={() => void copy(invite).catch(error => setStatus(accountError(error, text)))} />
              <AccountIconButton icon="trash" danger label={text("revokeInvite")} onClick={() => showConfirmation({ invite, operation: "revoke" })} />
            </div>
          </div>;
        })}</div>
        <AccountPager offset={offset} onPage={setOffset} nextOffset={state.data.nextOffset} />
      </> : <AccountLoader failure={state?.failure} />}
      <AccountError failure={delivery.failure} />
      {status && <p role="status" className="account-muted">{status}</p>}
    </section>
    {confirm && <AccountDialog key={confirm.invite.id + confirm.operation} title={text(confirm.operation === "revoke" ? "revokeInvite" : "rotateInvite")}
      actionLabel={text(confirm.operation === "revoke" ? "revoke" : confirm.operation === "rotateAndSend" ? "rotateAndSend" : "confirm")}
      danger={confirm.operation === "revoke"}
      onClose={() => showConfirmation()} onSubmit={() => act(confirm)}>
      <strong data-private={confirm.invite.email ? "" : undefined}>{confirm.invite.email ?? confirm.invite.id}</strong>
      <p className="account-muted">{text(confirm.operation === "revoke" ? "revokeInviteHelp"
        : confirm.operation === "rotateAndSend" ? "rotateAndSendHelp" : "rotateInviteHelp")}</p>
    </AccountDialog>}
  </>;
}
