import { Switch } from "@helpra/ui/primitives";
import { Input } from "@helpra/ui/primitives";
import { useState, type FormEvent } from "react";
import { z } from "zod";
import { externalIntegrationApi, smtpInputSchema, smtpSaveSchema, smtpViewSchema, type SmtpView } from "../../contracts/external-integrations.js";
import { CustomSelect } from "../CustomSelect.js";
import { Button } from "../primitives.js";
import { AccountDialog, AccountError, AccountField, AccountLoader } from "./AccountControls.js";
import { useAccountRequest, versionHeaders } from "./account-api.js";
import { publicSandbox } from "../publicSandbox.js";
import { useAccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";

const route = externalIntegrationApi.smtp;
const testResult = z.null();
const smtpFields = ["host", "port", "login", "secret", "from", "tlsPolicy"] as const;
type SmtpSave = z.infer<typeof smtpSaveSchema>;

function pendingSmtp(view: SmtpView, body: SmtpSave): SmtpView {
  if (!body.enabled) return { ...view, enabled: false };
  const { host, port, login, from, tlsPolicy, secret } = body.settings;
  return { ...view, enabled: true, settings: { host, port, login, from, tlsPolicy }, hasSecret: Boolean(secret || view.hasSecret) };
}

function fields(view: SmtpView) {
  const saved = view.settings;
  return { host: saved?.host ?? "", port: saved?.port.toString() ?? "", login: saved?.login ?? "",
    secret: "", from: saved?.from ?? "", tlsPolicy: saved?.tlsPolicy ?? "starttls" };
}

export function SmtpSettings({ csrf }: { csrf: string }) {
  const request = useAccountRequest();
  const state = useAccountResource(route, smtpViewSchema);
  const current = state.data;
  if (!current) return <AccountLoader failure={state?.failure} />;
  return <SmtpForm key={current.version} stored={current} csrf={csrf} pending={state.pending} onSave={async body => {
    try {
      await state.mutate(view => view && pendingSmtp(view, body), () => request(route, smtpViewSchema, {
        csrf, method: "PUT", headers: versionHeaders(current.version), body,
      }), (_, saved) => saved);
    } catch (error) { void state.refresh(true); throw error; }
  }} />;
}

function SmtpForm({ stored, csrf, pending, onSave }: {
  stored: SmtpView; csrf: string; pending?: boolean; onSave(body: SmtpSave): Promise<void>;
}) {
  const text = useAccountText();
  const request = useAccountRequest();
  const [enableDraft, setEnableDraft] = useState(false);
  const enabled = enableDraft || stored.enabled;
  const [draft, setDraft] = useState(() => fields(stored));
  const [testOpen, setTestOpen] = useState(false);
  const [tested, setTested] = useState(false);
  const action = useAccountAction("toast");
  const busy = action.busy || pending;
  const initial = fields(stored);
  const dirty = smtpFields.some(field => draft[field] !== initial[field]);
  const settings = smtpInputSchema.safeParse({ ...draft, port: Number(draft.port), secret: draft.secret || undefined });
  const matchesStoredLogin = stored.hasSecret && draft.login.trim() === initial.login && draft.host.trim().toLowerCase() === initial.host &&
    draft.port === initial.port && draft.tlsPolicy === initial.tlsPolicy;
  const canSubmit = settings.success && (publicSandbox || (draft.login.trim() ? Boolean(draft.secret || matchesStoredLogin) : !draft.secret));
  const headers = versionHeaders(stored.version);

  function toggle() {
    if (enabled && stored.enabled) {
      setEnableDraft(false);
      void action.run(() => onSave({ enabled: false }));
    } else if (enabled) {
      setEnableDraft(false); setDraft(initial); setTested(false);
    } else { setEnableDraft(true); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!enabled || !canSubmit || !settings.success) return;
    const body: SmtpSave = { enabled: true, settings: settings.data };
    void action.run(() => onSave(body));
  }

  async function test(values: FormData) {
    if (!settings.success) return;
    await request(route + "/test", testResult, {
      csrf, method: "POST", headers, body: { recipient: values.get("recipient"), settings: settings.data },
    });
    setTestOpen(false); setTested(true);
  }

  function edit(field: "host" | "port" | "login" | "secret" | "from", value: string) {
    setDraft(current => ({ ...current, [field]: value,
      ...(field === "port" && (value === "465" || value === "587") ? { tlsPolicy: value === "465" ? "implicit" : "starttls" } : {}),
    }));
    setTested(false);
  }

  return <section className="smtp-settings" aria-labelledby="smtp-heading">
    <form onSubmit={save} noValidate>
      <div className="smtp-heading">
        <h2 id="smtp-heading">{text("smtpTitle")}</h2>
        <Switch checked={enabled} aria-label={text("smtpSwitch")}
          onCheckedChange={toggle} disabled={busy} />
      </div>
      {enabled && <div className="smtp-status">
        <small role="status">{text(pending ? "saving" : stored.enabled ? "smtpActive" : "smtpFill")}</small>
        <CustomSelect aria-label={text("smtpTls")} value={draft.tlsPolicy} className="smtp-tls" disabled={busy}
          onChange={value => {
            if (value === "starttls" || value === "implicit") {
              setDraft(current => ({ ...current, tlsPolicy: value })); setTested(false);
            }
          }} options={[{ value: "starttls", label: "STARTTLS" }, { value: "implicit", label: text("smtpImplicit") }]} />
      </div>}
      <fieldset className="smtp-fields" disabled={!enabled || busy}>
        <AccountField label={text("smtpHost")}>
          <Input containerClassName="design-inline-field" value={draft.host} placeholder="smtp.example.com" maxLength={253} onChange={event => edit("host", event.target.value)} />
        </AccountField>
        <AccountField label={text("smtpPort")}>
          <Input containerClassName="design-inline-field" value={draft.port} placeholder="587" inputMode="numeric" maxLength={5} onChange={event => edit("port", event.target.value)} />
        </AccountField>
        <AccountField label={text("smtpLogin")}>
          <Input containerClassName="design-inline-field" value={draft.login} placeholder="design@example.com" autoComplete="off" maxLength={512}
            onChange={event => edit("login", event.target.value)} data-private="" />
        </AccountField>
        {!publicSandbox && <AccountField label={text("password")}>
          <Input containerClassName="design-inline-field" value={draft.secret} type="password" placeholder={text(matchesStoredLogin ? "smtpStoredPassword" : "smtpPasswordHint")}
            autoComplete="new-password" maxLength={1024} onChange={event => edit("secret", event.target.value)} data-private="" />
        </AccountField>}
        <AccountField label={text("smtpFrom")}>
          <Input containerClassName="design-inline-field" value={draft.from} placeholder="Helpra Design <design@example.com>" maxLength={512}
            onChange={event => edit("from", event.target.value)} data-private="" />
        </AccountField>
      </fieldset>
      {!stored.enabled && <p className="account-muted smtp-note">{text("smtpManual")}</p>}
      <AccountError failure={action.failure} />
      {tested && <p role="status" className="account-muted smtp-note">{text(publicSandbox ? "smtpDemoTested" : "smtpSent")}</p>}
      <div className="smtp-actions">
        <Button disabled={!enabled || !canSubmit || busy} onClick={() => { setTested(false); setTestOpen(true); }}>{text("smtpTest")}</Button>
        {enabled && (dirty || !stored.enabled || pending) && <Button variant="primary" type="submit" disabled={!canSubmit || busy}>{text("save")}</Button>}
      </div>
    </form>
    {testOpen && <AccountDialog className="account-integration-dialog" title={text("smtpTest")} actionLabel={text("smtpSend")}
      onSubmit={test} onClose={() => setTestOpen(false)}>
      <AccountField label={text("smtpRecipient")}><Input containerClassName="design-inline-field" name="recipient" type="email" required maxLength={512}
        placeholder="name@example.com" autoComplete="email" data-dialog-autofocus="" data-private="" /></AccountField>
    </AccountDialog>}
  </section>;
}
