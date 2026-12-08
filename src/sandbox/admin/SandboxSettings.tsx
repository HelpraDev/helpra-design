import { useEffect, useMemo, useState } from "react";
import { AccountFeedback } from "../../ui/external/AccountFeedback.js";
import { AccountSettings } from "../../ui/external/AccountSettings.js";
import { Login } from "../../ui/external/Login.js";
import { AccountRequestContext } from "../../ui/external/account-api.js";
import { ResourceCacheContext, SessionResources } from "../../ui/external/resource-cache.js";
import { StartupReady } from "../../ui/StartupSplash.js";
import { useWorkbenchLanguage } from "../../ui/workbenchI18n.js";
import type { SandboxClient } from "../SandboxClient.js";
import { SandboxAdmin } from "./SandboxAdmin.js";
import type { AdminScreen } from "./screens.js";

export function SandboxSettings({ client, admin, page, query, preview }: {
  client: SandboxClient; admin: SandboxAdmin; page: Exclude<AdminScreen, "login">; query: string; preview?: boolean;
}) {
  const { language } = useWorkbenchLanguage();
  const request = useMemo(() => admin.requestFor(language), [admin, language]);
  return <AccountRequestContext value={request}>
    <AccountSettings admin page={page} query={query} client={client} userId={admin.userId} csrf=""
      sampleToken={preview && page === "tokens" ? admin.sampleToken : undefined} />
  </AccountRequestContext>;
}

export function SandboxAdminPreview({ client, screen }: { client: SandboxClient; screen: AdminScreen }) {
  const [admin] = useState(() => new SandboxAdmin());
  const [resources] = useState(() => new SessionResources());
  useEffect(() => () => resources.clear(), [resources]);
  return <ResourceCacheContext value={resources}>
    <AccountFeedback>
      {screen === "login" ? <><StartupReady /><Login demoEmail={admin.getHome().email} /></> :
        <SandboxSettings client={client} admin={admin} page={screen} query="" preview />}
    </AccountFeedback>
  </ResourceCacheContext>;
}
