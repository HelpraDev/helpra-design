import { browserUuid } from '../../shared/browser-uuid.js';
import { Input, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@helpra/ui/primitives";
import { useEffect, useState } from "react";
import { z } from "zod";
import { connectedDeviceSchema, issuedPatSchema, oauthPaths, patLifetimeSchema, personalTokenSchema } from "../../contracts/external-credentials.js";
import { Button, Icon } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountDialog, AccountField, AccountLoader, AccountSelectField } from "./AccountControls.js";
import { AccountHeading } from "./AccountShell.js";
import { ConnectedDevices, type ConnectedDevice } from "./ConnectedDevices.js";
import { RevokeCredentialButton } from "./RevokeCredentialButton.js";
import { copyOneTimeLink, useAccountRequest, versionHeaders } from "./account-api.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { useAccountText } from "./account-copy.js";
import { ExternalAuthError } from "./api.js";
import { credentialText } from "./credential-copy.js";
import { credentialDate, credentialUse } from "./credential-dates.js";
import { publicSandbox } from "../publicSandbox.js";
import { demoTokenSchema, issuedDemoTokenSchema } from "../../sandbox/admin/demo-token.js";

type Token = z.infer<typeof personalTokenSchema>;
type Issued = z.infer<typeof issuedPatSchema>;
type Days = z.infer<typeof patLifetimeSchema>;
type RevokeTarget = { kind: "token"; item: Token } | { kind: "device"; item: ConnectedDevice };
const tokenList = z.array(publicSandbox ? demoTokenSchema : personalTokenSchema);
const issuedToken = publicSandbox ? issuedDemoTokenSchema : issuedPatSchema;
const deviceList = z.array(connectedDeviceSchema);
const revocation = z.strictObject({ revoked: z.literal(true) });

export function AccessTokens({ csrf, sample }: { csrf: string; sample?: Issued }) {
  const { language } = useWorkbenchLanguage();
  const account = useAccountText();
  const request = useAccountRequest();
  const text = (key: Parameters<typeof credentialText>[1]) => credentialText(language, key);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState(publicSandbox ? sample : undefined);
  const [target, setTarget] = useState<RevokeTarget>();
  const [status, setStatus] = useState("");
  const tokens = useAccountResource(oauthPaths.tokens, tokenList);
  const devices = useAccountResource(oauthPaths.devices, deviceList);
  const revokeAction = useAccountAction("toast");

  useEffect(() => {
    const clear = () => { setCreated(undefined); setStatus(""); };
    window.addEventListener("pagehide", clear);
    window.addEventListener("pageshow", clear);
    return () => {
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("pageshow", clear);
    };
  }, []);

  async function revoke(target: RevokeTarget) {
    const base = target.kind === "token" ? oauthPaths.tokens : oauthPaths.devices;
    const { id, version } = target.item;
    setTarget(undefined);
    const save = () => request(base + "/" + id, revocation, { method: "DELETE", csrf, headers: versionHeaders(version) });
    try {
      if (target.kind === "token") await tokens.mutate(rows => rows?.filter(row => row.id !== id), save);
      else await devices.mutate(rows => rows?.filter(row => row.id !== id), save);
      if (created?.token.id === id) setCreated(undefined);
      setStatus(text("revoked"));
    } finally {
      void (target.kind === "token" ? tokens.refresh(true) : devices.refresh(true));
    }
  }

  return <>
    <AccountHeading title={account("tokens")}
      action={<Button variant="primary" icon="plus" disabled={tokens.pending} onClick={() => { setStatus(""); setCreating(true); }}>{text("create")}</Button>} />
    <div className="personal-access-column">
      {status && <p role="status" className="account-muted personal-access-status">{status}</p>}
      <section aria-label={language === "ru" ? "Персональные токены доступа" : "Personal access tokens"}>
        {created && <div className="personal-token-reveal" role="region" aria-label={text("secret")}>
          <p><Icon name="check" /><span>{text("created")} {created.token.label}</span></p>
          <div>
            <Input containerClassName="design-inline-field" aria-label={text("secret")} readOnly value={created.secret} autoComplete="off" spellCheck={false} data-private="" />
            <Button icon="copy" onClick={async () => {
              try { await copyOneTimeLink(created.secret); setStatus(text("copied")); }
              catch { setStatus(text("copyFailed")); }
            }}>{text("copy")}</Button>
          </div>
          <small>{text(publicSandbox ? "demoToken" : "once")}</small>
        </div>}
        {tokens.data ? tokens.data.length > 0 ? <TokenRows rows={tokens.data} pending={tokens.pending} onRevoke={item => setTarget({ kind: "token", item })} />
          : <p className="account-muted">{text("noTokens")}</p> : <AccountLoader failure={tokens?.failure} />}
      </section>
      {devices.data ? <ConnectedDevices devices={devices.data} pending={devices.pending}
        onRevoke={item => setTarget({ kind: "device", item })} /> : <AccountLoader failure={devices?.failure} />}
    </div>
    {creating && <CreateToken csrf={csrf} onClose={() => setCreating(false)} onCreate={value => {
      setCreated(value);
      setCreating(false);
      tokens.update(rows => [value.token, ...(rows ?? []).filter(row => row.id !== value.token.id)]);
      void tokens.refresh(true);
    }} onConflict={() => void tokens.refresh(true)} />}
    {target && <AccountDialog title={text("revokeTitle")} actionLabel={text("revoke")} className="personal-access-dialog"
      onClose={() => setTarget(undefined)} onSubmit={() => revokeAction.run(() => revoke(target))} danger>
      <p>«{target.item.label}». {text("revokeHint")}</p>
    </AccountDialog>}
  </>;
}

function TokenRows({ rows, pending, onRevoke }: { rows: Token[]; pending?: boolean; onRevoke(token: Token): void }) {
  const { language } = useWorkbenchLanguage();
  const text = (key: Parameters<typeof credentialText>[1]) => credentialText(language, key);
  return <Table className="personal-token-table" wrapperClassName="personal-token-table-wrap" variant="edge" responsive="stack" role="table">
    <TableHeader role="rowgroup"><TableRow role="row">
      {(["tokenName", "prefix", "expiry", "lastUsed"] as const).map(key => <TableHead key={key} role="columnheader">{text(key)}</TableHead>)}
      <TableHead role="columnheader" aria-label={text("action")} />
    </TableRow></TableHeader>
    <TableBody role="rowgroup">{rows.map(token => <TableRow role="row" key={token.id}>
      <TableCell role="cell"><strong>{token.label}</strong></TableCell>
      <TableCell role="cell" mobileLabel={text("prefix")}><code>{token.displayPrefix}…</code></TableCell>
      <TableCell role="cell" mobileLabel={text("expiry")}>{credentialDate(token.expiresAt, language)}</TableCell>
      <TableCell role="cell" mobileLabel={text("lastUsed")}>{token.lastUsedAt ? credentialUse(token.lastUsedAt, language) : text("unused")}</TableCell>
      <TableCell role="cell" textAlign="end">
        <RevokeCredentialButton label={`${text("revoke")} «${token.label}»`} disabled={pending} onClick={() => onRevoke(token)} />
      </TableCell>
    </TableRow>)}</TableBody>
  </Table>;
}

function CreateToken({ csrf, onCreate, onClose, onConflict }: {
  csrf: string; onCreate(value: Issued): void; onClose(): void; onConflict(): void;
}) {
  const { language } = useWorkbenchLanguage();
  const request = useAccountRequest();
  const text = (key: Parameters<typeof credentialText>[1]) => credentialText(language, key);
  const [days, setDays] = useState<Days>(90);
  const [creationKey] = useState(() => browserUuid());
  const [conflict, setConflict] = useState(false);

  async function create(fields: FormData) {
    try {
      const result = await request(oauthPaths.tokens, issuedToken, { method: "POST", csrf,
        headers: { "Idempotency-Key": creationKey }, body: { label: fields.get("label"), days,
          ...(publicSandbox ? {} : { password: fields.get("password") }) } });
      onCreate(result);
    } catch (error) {
      if (!(error instanceof ExternalAuthError) || error.code !== "credential_conflict") throw error;
      setConflict(true);
      onConflict();
    }
  }

  return <AccountDialog title={text("create")} actionLabel={text("create")} className="personal-access-dialog"
    onClose={onClose} onSubmit={create} disabled={conflict}>
    <p className="account-muted">{text(publicSandbox ? "demoToken" : "tokenIntro")}</p>
    <AccountField label={text("tokenName")}><Input containerClassName="design-inline-field" name="label" maxLength={32} required data-dialog-autofocus="" /></AccountField>
    <AccountSelectField label={text("expiry")} value={String(days)}
      options={([7, 30, 90] as const).map(value => ({ value: String(value), label: `${value} ${language === "ru" ? "дней" : "days"}` }))}
      onChange={value => setDays(patLifetimeSchema.parse(Number(value)))} />
    {!publicSandbox && <>
      <AccountField label={text("currentPassword")}><Input containerClassName="design-inline-field" name="password" type="password" autoComplete="current-password" required /></AccountField>
      <p className="account-muted">{text("tokenRights")}</p>
    </>}
    {conflict && <p className="account-error" role="alert">{text("repeatIssue")}</p>}
  </AccountDialog>;
}
