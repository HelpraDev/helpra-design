import { Details, Input } from "@helpra/ui/primitives";
import { useEffect, useState, type FormEvent } from "react";
import { z } from "zod";
import { oauthPaths, consentSchema } from "../../contracts/external-credentials.js";
import { Brand } from "../Brand.js";
import { Button, Icon } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { accountError, permissionLabels, useAccountText } from "./account-copy.js";
import { accountRequest } from "./account-api.js";
import { useAccountAction } from "./account-resource.js";
import { ExternalAuthError } from "./api.js";
import { externalCopy } from "./copy.js";
import { credentialText, scopeNames } from "./credential-copy.js";
import { DeviceIcon } from "./DeviceIcon.js";
import { AccountSkeleton } from "./AccountControls.js";
import { useStartupReady } from "../StartupSplash.js";

type Consent = z.infer<typeof consentSchema>;
type Decision = "approved" | "denied";
const decisionSchema = z.strictObject({ redirectTo: z.url().optional() });

function safeCallback(redirect: string): string {
  const url = new URL(redirect);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      !url.port || url.pathname !== oauthPaths.callback || url.username || url.password || url.hash ||
      url.searchParams.get("iss") !== location.origin) throw new ExternalAuthError("invalid_oauth_request");
  return url.href;
}

export function CliConsent({ csrf }: { csrf: string }) {
  const { language } = useWorkbenchLanguage();
  const text = (key: Parameters<typeof credentialText>[1]) => credentialText(language, key);
  const account = useAccountText();
  const device = location.pathname === oauthPaths.device;
  const query = location.search;
  const [consent, setConsent] = useState<Consent>();
  const [finished, setFinished] = useState<Decision>();
  const [initialError, setInitialError] = useState<{ cause: unknown }>();
  const action = useAccountAction();
  const path = oauthPaths.consent;
  useStartupReady(device || Boolean(consent || initialError));

  useEffect(() => {
    if (device) return;
    const controller = new AbortController();
    void accountRequest(path + "/prepare", consentSchema, { method: "POST", csrf,
      body: { kind: "browser", query }, signal: controller.signal }).then(
      value => { if (!controller.signal.aborted) setConsent(value); },
      cause => { if (!controller.signal.aborted) setInitialError({ cause }); },
    );
    return () => controller.abort();
  }, [device, path, query, csrf]);

  function checkCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const userCode = new FormData(event.currentTarget).get("code");
    void action.run(async () => setConsent(await accountRequest(path + "/prepare", consentSchema,
      { method: "POST", csrf, body: { kind: "device", userCode } })));
  }

  function decide(allow: boolean) {
    if (!consent) return;
    const { kind, id, nonce } = consent;
    void action.run(async () => {
      const response = await accountRequest(path + "/decision", decisionSchema, { method: "POST", csrf,
        body: { kind, id, nonce, allow } });
      if (response.redirectTo) location.replace(safeCallback(response.redirectTo));
      else setFinished(allow ? "approved" : "denied");
    });
  }

  const failure = action.failure ?? (initialError && { error: initialError.cause });
  const feedback = failure && <p role="alert" className="external-auth-error">{
    failure.error instanceof ExternalAuthError && failure.error.code === "invalid_oauth_request" ? text("unavailable")
      : failure.error instanceof ExternalAuthError && failure.error.code === "auth_rate_limited" ? account("rateLimited")
        : accountError(failure.error, account)
  }</p>;
  return <main className="external-auth-page">
    <div className={finished ? "external-auth-shell cli-result-shell" : "external-auth-shell cli-consent-shell"}>
      <Brand variant="home" />
      <section className={finished ? "external-auth-card cli-result-card" : "external-auth-card cli-consent-card"}
        aria-labelledby="cli-consent-title">
        {finished ? <ConsentResult decision={finished} /> : consent ? <>
          <ConsentDetails consent={consent} />
          <div className="cli-consent-actions">
            <Button disabled={action.busy} onClick={() => decide(false)}>{text("cancel")}</Button>
            <Button variant="primary" disabled={action.busy} onClick={() => decide(true)}>{text("allow")}</Button>
          </div>
          {feedback}
        </> : device ? <>
          <div className="external-auth-intro"><h1 id="cli-consent-title">{text("enterCode")}</h1><p>{text("deviceIntro")}</p></div>
          <form className="external-auth-fields" onSubmit={checkCode}>
            <label>{text("codeLabel")}<Input containerClassName="design-inline-field" name="code" maxLength={12} placeholder="ABCD-EFGH" autoComplete="off" required /></label>
            <Button size="md" className="external-auth-submit" variant="primary" type="submit" disabled={action.busy}>{text("continue")}</Button>
          </form>
          {feedback}
        </> : <>
          <h1 id="cli-consent-title">{text("consent")}</h1>
          {feedback ?? <AccountSkeleton />}
        </>}
      </section>
      {!finished && <p className="external-auth-caption">{text("captionStart")}<br />{text("captionEnd")}</p>}
    </div>
  </main>;
}

function ConsentResult({ decision }: { decision: Decision }) {
  const { language } = useWorkbenchLanguage();
  const text = (key: Parameters<typeof credentialText>[1]) => credentialText(language, key);
  const [manualClose, setManualClose] = useState(false);
  return <>
    <span className="cli-result-icon"><Icon name={decision === "approved" ? "check" : "close"} size={26} /></span>
    <h1 id="cli-consent-title">{text(decision)}</h1>
    {decision === "approved" && <dl className="cli-result-server">
      <dt>{text("server")}</dt><dd>{location.host}</dd>
    </dl>}
    <p role="status">{text(manualClose ? "manualClose" : "returnTerminal")}</p>
    <Button onClick={() => { window.close(); setManualClose(true); }}>{text("closeTab")}</Button>
  </>;
}

function ConsentDetails({ consent }: { consent: Consent }) {
  const { language } = useWorkbenchLanguage();
  const text = (key: Parameters<typeof credentialText>[1]) => credentialText(language, key);
  const { user, permissions, scopes, resources, compareCode } = consent;
  const canEdit = permissions.includes("canvas.edit") && scopes.includes("edit");
  const canDiscuss = permissions.includes("comments.write") && scopes.includes("review");
  const channel = resources.includes("mcp") ? "MCP" : "API";
  const role = user.globalRole === "Admin" ? externalCopy[language].admin
    : consent.multipleRoles ? text("assignedRoles") : projectRole(consent.role, language);
  return <>
    <div className="external-auth-intro"><h1 id="cli-consent-title">{text("consent")}</h1><p>{text("connectTools")}</p></div>
    <div className="cli-consent-identity">
      <DeviceIcon kind="terminal-laptop" />
      <div><strong>{text("terminal")} {consent.deviceLabel}</strong><span>helpra-design CLI · {location.host}</span></div>
    </div>
    <div className="cli-consent-account">
      <small>{text("signedInAs")}</small>
      <div><div><strong data-private="">{user.name}</strong><span data-private="">{user.email}</span></div><span>{role}</span></div>
    </div>
    <div className="cli-consent-rights">
      <h2>{text("access")}</h2>
      <ul className="cli-consent-permissions">
        {(resources.includes("mcp") || resources.includes("api")) && scopes.includes("read") &&
          <li><Icon name="check" /><span>{text(canEdit ? "edit" : canDiscuss ? "review" : "view")}<br />{text("projects")} {channel}</span></li>}
        {resources.includes("bridge") && <li><Icon name="check" /><span>{text("bridge")}</span></li>}
      </ul>
      <Details className="cli-consent-scope" summary={text("permissions")}>
        <small>{text("scope")} · {scopes.map(scope => scopeNames[scope][language === "ru" ? 0 : 1]).join(", ")}</small>
        <small>{resources.map(resource => ({ mcp: "MCP", api: "API", bridge: "Orca / T3 Code" })[resource]).join(" · ")}</small>
        {permissions.length > 0 && <small>{permissions.map(permission => permissionLabels[permission][language === "ru" ? 0 : 1]).join(" · ")}</small>}
      </Details>
    </div>
    {compareCode && <div className="cli-confirmation-code"><span>{text("comparison")}</span><code>{compareCode.replace("-", " · ")}</code></div>}
  </>;
}

const roleLabels = new Map([["designer", "Designer"], ["client", "Client"], ["developer", "Developer"]]);
function projectRole(role: Consent["role"], language: "ru" | "en"): string {
  if (!role) return externalCopy[language].member;
  return language === "en" ? roleLabels.get(role.id) ?? role.name : role.name;
}
